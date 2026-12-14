import type { Database } from 'bun:sqlite';
import { describe, expect, type Mock, mock, test } from 'bun:test';
import type { OAuth2Client } from 'google-auth-library';
import type { EventRepository } from '../../src/database/repositories/event.repository.ts';
import type { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../src/database/repositories/participant-google-sync.repository.ts';
import type { GoogleCalendarApi } from '../../src/services/google/calendar-api.ts';
import { GooglePushFailures, PushFailureReceiptCodec } from '../../src/services/google/push-failure.ts';
import { createParticipantPushScheduler, createPushScheduler } from '../../src/services/google/push-scheduler.ts';
import { retryFailedGooglePush } from '../../src/services/google/retry-failed-push.ts';
import type { GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';
import { GooglePushAckReceiptCodec } from './google-push-ack-receipt.ts';
import { makeGoogleJob, makeGoogleQueue } from './google-sync-mocks.ts';

interface ProvenanceFixture {
  db: Database;
  eventRepo: EventRepository;
  syncRepo: GoogleSyncRepository;
  participantSyncRepo: ParticipantGoogleSyncRepository;
  event: { id: number };
  oauthService: { getAuthClient: Mock<() => Promise<OAuth2Client>> };
}

type ProcessJob = (job: {
  id: string;
  name: string;
  data: GoogleSyncJobData;
  attemptsMade: number;
  opts?: { attempts?: number };
}) => Promise<void>;

function failures(f: ProvenanceFixture): GooglePushFailures {
  return new GooglePushFailures({ ...f, sendMessage: async () => {} });
}

async function assertRepairRefused(f: ProvenanceFixture, receiptId: number): Promise<void> {
  const getJob = mock(async () => undefined);
  const add = mock(async () => {
    throw new Error('Unproven target must not be queued');
  });
  await expect(
    retryFailedGooglePush(makeGoogleQueue({ getJob, add }), f.syncRepo, failures(f), receiptId, true),
  ).rejects.toThrow('no proven original target');
  expect(getJob).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
  expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receiptId)!.details!).resolvedAt).toBeUndefined();
}

/** Keep the actual worker fixture and process-wide BullMQ replacement in their owning test file. */
export function registerDeleteFailureProvenanceTests(
  createFixture: (api: Partial<GoogleCalendarApi>) => ProvenanceFixture,
  processJob: ProcessJob,
): void {
  describe('terminal failure cannot authorize an observed DELETE target', () => {
    test.each([
      { type: 'push-event', userId: 100, observedId: 'observed-owner-copy', observedCalendar: null },
      {
        type: 'push-participant-event',
        userId: 200,
        observedId: 'observed-participant-copy',
        observedCalendar: 'observed-participant-calendar',
      },
    ] as const)('$type preserves missing original IDs through terminal auth failure and repair', async (copy) => {
      const deleteEvent = mock(async () => {});
      const f = createFixture({ deleteEvent });
      try {
        f.eventRepo.updateSyncFields(f.event.id, { google_event_id: 'observed-owner-copy' });
        f.db.run('UPDATE events SET google_calendar_id = NULL WHERE id = ?', [f.event.id]);
        f.participantSyncRepo.upsert(200, f.event.id, {
          google_event_id: 'observed-participant-copy',
          google_calendar_id: 'observed-participant-calendar',
          sync_status: 'synced',
        });
        const authError = new Error('Synthetic terminal OAuth transport failure');
        f.oauthService.getAuthClient.mockImplementation(async () => {
          throw authError;
        });
        const data = {
          type: copy.type,
          userId: copy.userId,
          eventId: f.event.id,
          action: 'delete',
          connectionGeneration: 0,
        } satisfies GoogleSyncJobData;
        await expect(
          processJob({ id: 'idless-terminal-auth', name: data.type, data, attemptsMade: 4, opts: { attempts: 5 } }),
        ).rejects.toBe(authError);
        const row = f.syncRepo.getRecentLogs(copy.userId, 1)[0]!;
        const receipt = PushFailureReceiptCodec.parse(row.details!);
        expect(receipt.payload).toEqual(data);
        expect(receipt).toMatchObject({
          deleteTargetProvenance: 'unproven',
          requiresReconciliation: true,
          observedTarget: {
            provenance: 'unproven_current_binding',
            googleEventId: copy.observedId,
            calendarId: copy.observedCalendar,
          },
        });
        expect(deleteEvent).not.toHaveBeenCalled();
        await assertRepairRefused(f, row.id);
        // A directly supplied failureLogId must not bypass the public repair helper's refusal.
        await expect(
          processJob({
            id: 'direct-unproven-repair',
            name: data.type,
            data: { ...data, failureLogId: row.id },
            attemptsMade: 0,
          }),
        ).rejects.toThrow('no proven original target');
        expect(f.oauthService.getAuthClient).toHaveBeenCalledTimes(1);
        expect(deleteEvent).not.toHaveBeenCalled();
        f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
        f.syncRepo.pruneOldLogs(30);
        expect(f.syncRepo.getLogById(row.id)?.details).toBe(row.details);
        expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe(
          'observed-participant-copy',
        );
      } finally {
        f.db.close();
      }
    });

    test.each([
      'push-event',
      'push-participant-event',
    ] as const)('%s preserves explicit captured absence when a later mapping is available', async (type) => {
      const deleteEvent = mock(async () => {});
      const f = createFixture({ deleteEvent });
      try {
        const userId = type === 'push-event' ? 100 : 200;
        f.syncRepo.upsertSyncState(userId, 'synthetic-scope');
        const original = { connectionGeneration: 0 };
        f.eventRepo.updateSyncFields(f.event.id, {
          google_event_id: 'later-owner-copy',
          google_calendar_id: 'later-owner-calendar',
          sync_status: 'pending_push',
        });
        f.participantSyncRepo.upsert(200, f.event.id, {
          google_event_id: 'later-participant-copy',
          google_calendar_id: 'later-participant-calendar',
          sync_status: 'synced',
        });
        const add = mock(async (_name: string, data: GoogleSyncJobData) => makeGoogleJob(data));
        const queue = makeGoogleQueue({ add });
        const schedule =
          type === 'push-event'
            ? createPushScheduler(f.syncRepo, f.eventRepo, queue)
            : createParticipantPushScheduler(f.syncRepo, f.participantSyncRepo, queue);
        await schedule(userId, f.event.id, 'delete', original);
        expect(add).toHaveBeenCalledTimes(1);
        const [, data] = add.mock.calls[0]!;
        expect(data).toEqual({
          type,
          userId,
          eventId: f.event.id,
          action: 'delete',
          connectionGeneration: 0,
        });
        await processJob({ id: 'captured-absence', name: data.type, data, attemptsMade: 0 });
        expect(deleteEvent).not.toHaveBeenCalled();
        const row = f.syncRepo.getRecentLogs(userId, 1)[0]!;
        expect(row.google_event_id).toBe(type === 'push-event' ? 'later-owner-copy' : 'later-participant-copy');
        expect(GooglePushAckReceiptCodec.parse(row.details!)).toMatchObject({
          outcome: 'delete_not_attempted',
          requiresReconciliation: true,
          connectionGeneration: 0,
        });
        const getJob = mock(async () => undefined);
        const repairAdd = mock(async (_name: string, payload: GoogleSyncJobData) => makeGoogleJob(payload));
        await expect(
          retryFailedGooglePush(makeGoogleQueue({ getJob, add: repairAdd }), f.syncRepo, failures(f), row.id, true),
        ).rejects.toThrow('No Google push failure receipt');
        expect(getJob).not.toHaveBeenCalled();
        expect(repairAdd).not.toHaveBeenCalled();
        expect(f.eventRepo.findById(f.event.id, 100)?.google_event_id).toBe('later-owner-copy');
        expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe(
          'later-participant-copy',
        );
        f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
        f.syncRepo.pruneOldLogs(30);
        expect(f.syncRepo.getLogById(row.id)?.details).toBe(row.details);
      } finally {
        f.db.close();
      }
    });

    test('a legacy receipt without captured-payload provenance remains unresolved', async () => {
      const deleteEvent = mock(async () => {});
      const f = createFixture({ deleteEvent });
      try {
        const authError = new Error('Synthetic terminal OAuth transport failure');
        f.oauthService.getAuthClient.mockImplementation(async () => {
          throw authError;
        });
        const data: GoogleSyncJobData = {
          type: 'push-event',
          userId: 100,
          eventId: f.event.id,
          action: 'delete',
          googleEventId: 'original-copy',
          calendarId: 'original-calendar',
          connectionGeneration: 0,
        };
        await expect(
          processJob({ id: 'old-delete-receipt', name: data.type, data, attemptsMade: 4, opts: { attempts: 5 } }),
        ).rejects.toBe(authError);
        const row = f.syncRepo.getRecentLogs(100, 1)[0]!;
        const receipt = PushFailureReceiptCodec.parse(row.details!);
        expect(receipt.deleteTargetProvenance).toBe('captured_payload');
        f.db.run('UPDATE sync_log SET details = ? WHERE id = ?', [
          JSON.stringify({ ...receipt, deleteTargetProvenance: undefined }),
          row.id,
        ]);
        await assertRepairRefused(f, row.id);
        expect(deleteEvent).not.toHaveBeenCalled();
      } finally {
        f.db.close();
      }
    });
  });
}
