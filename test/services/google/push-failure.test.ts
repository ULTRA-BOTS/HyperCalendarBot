import { Database } from 'bun:sqlite';
import { describe, expect, mock, test } from 'bun:test';
import { type JobsOptions, UnrecoverableError } from 'bullmq';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import type { EnvConfig } from '../../../src/config/env.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { handleDeleteEvent } from '../../../src/services/ai/tool-handlers/events.ts';
import { EventChangeNotifier } from '../../../src/services/event/event-change-notifier.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import type { GoogleCalendarApi } from '../../../src/services/google/calendar-api.ts';
import type { GoogleOAuthService } from '../../../src/services/google/oauth.ts';
import { GooglePushFailures, PushFailureReceiptCodec } from '../../../src/services/google/push-failure.ts';
import { createParticipantPushScheduler, createPushScheduler } from '../../../src/services/google/push-scheduler.ts';
import { retryFailedGooglePush } from '../../../src/services/google/retry-failed-push.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { ReminderMaterializer } from '../../../src/services/notification/materializer.ts';
import { jsonCodec } from '../../../src/utils/json-codec.ts';
import { makeGoogleApi, makeGoogleJob, makeGoogleQueue } from '../../helpers/google-sync-mocks.ts';
import { awaitOperationBoundary } from '../../helpers/held-operation.ts';
import { mockBullmq } from '../../helpers/mock-bullmq.ts';
import { flushPromises } from '../../helpers/mock-context.ts';
import { createEventToolFixture, USER_ID } from '../ai/tool-handlers/events-fixtures.ts';

type JobProcessor = (job: {
  id: string;
  name: string;
  data: GoogleSyncJobData;
  attemptsMade: number;
  opts?: { attempts?: number };
}) => Promise<void>;
let capturedProcessor: JobProcessor = async () => {};
const mockQueueAdd = mock(async () => ({ id: 'synthetic-job' }));
mockBullmq({
  Queue: class {
    add = mockQueueAdd;
  },
  Worker: class {
    constructor(_name: string, processor: JobProcessor) {
      capturedProcessor = processor;
    }
    on() {}
  },
});
const { createGoogleSyncQueue } = await import('../../../src/services/google/sync-queue.ts');

function makeConfig(partial: Partial<EnvConfig>): EnvConfig {
  return partial as unknown as EnvConfig;
}

function makeOAuthService(partial: Partial<GoogleOAuthService>): GoogleOAuthService {
  return partial as unknown as GoogleOAuthService;
}

function makeQueueAdd() {
  return mock(async (name: string, data: GoogleSyncJobData, options?: JobsOptions) =>
    makeGoogleJob(data, options, options?.jobId, name),
  );
}

function actualPushFixture(api: Partial<GoogleCalendarApi>) {
  const db = new Database(':memory:');
  runMigrations(db, migrations);
  db.run('INSERT INTO users (telegram_id) VALUES (100), (200)');
  const eventRepo = new EventRepository(db);
  const syncRepo = new GoogleSyncRepository(db);
  const participantSyncRepo = new ParticipantGoogleSyncRepository(db);
  syncRepo.upsertSyncState(100, 'calendar');
  const event = eventRepo.create({
    user_id: 100,
    title: 'Synthetic event',
    start_at: '2027-01-01T10:00:00Z',
    timezone: 'UTC',
  });
  eventRepo.updateSyncFields(event.id, { sync_status: 'pending_push', google_event_id: 'synthetic-copy' });
  const notices: string[] = [];
  mockQueueAdd.mockClear();
  const oauthService = { getAuthClient: mock(async () => new OAuth2Client()) };
  createGoogleSyncQueue({
    db,
    eventRepo,
    syncRepo,
    participantSyncRepo,
    calendarRepo: new GoogleCalendarRepository(db),
    config: makeConfig({ PUBLIC_DOMAIN: 'https://example.invalid' }),
    redisUrl: 'redis://localhost:6379',
    oauthService: makeOAuthService(oauthService),
    createCalendarApi: () => makeGoogleApi(api),
    sendMessage: async (_userId: number, text: string) => {
      notices.push(text);
    },
  });
  return { db, eventRepo, syncRepo, participantSyncRepo, event, notices, oauthService };
}

describe('real push reaches a terminal outcome after its retry budget', () => {
  test.each([429, 403, 404])('final HTTP %s persists failure, reports once, and never clones the job', async (code) => {
    const error = Object.assign(new Error('Synthetic Google failure'), { code });
    const updateEvent = mock(async () => {
      throw error;
    });
    const f = actualPushFixture({ updateEvent });
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(
          capturedProcessor({
            id: 'bounded-real-push',
            name: 'push-event',
            opts: { attempts: 5 },
            attemptsMade: attempt,
            data: { type: 'push-event', userId: 100, eventId: f.event.id, action: 'update' },
          }),
        ).rejects.toBe(error);
        expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe(attempt === 4 ? 'push_failed' : 'pending_push');
        expect(f.notices).toHaveLength(attempt === 4 ? 1 : 0);
      }
      expect(updateEvent).toHaveBeenCalledTimes(5);
      expect(mockQueueAdd).not.toHaveBeenCalled();
      const receipts = f.syncRepo.getRecentLogs(100, 10);
      expect(receipts).toHaveLength(1);
      const details = PushFailureReceiptCodec.parse(receipts[0]!.details!);
      expect(details.kind).toBe('push_failed');
      expect(details.attempts).toBe(5);
      expect(details.jobId).toBe('bounded-real-push');
      expect(details.payload).toMatchObject({ type: 'push-event', userId: 100, eventId: f.event.id, action: 'update' });
      expect(details.code).toBe(code);
    } finally {
      f.db.close();
    }
  });

  test('an old final failure cannot mark a newer local payload failed', async () => {
    let rejectRequest: (error: Error) => void = () => {};
    const updateEvent = mock(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );
    const f = actualPushFixture({ updateEvent });
    try {
      const work = capturedProcessor({
        id: 'stale-final-push',
        name: 'push-event',
        opts: { attempts: 5 },
        attemptsMade: 4,
        data: { type: 'push-event', userId: 100, eventId: f.event.id, action: 'update' },
      });
      await flushPromises();
      f.eventRepo.update(f.event.id, 100, { title: 'Newer desired title' });
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const error = Object.assign(new Error('Synthetic old failure'), { code: 429 });
      rejectRequest(error);
      await expect(work).rejects.toBe(error);
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      expect(f.eventRepo.findById(f.event.id, 100)?.title).toBe('Newer desired title');
      expect(f.notices).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  test('failed deletion retains its external target after the local row is removed and log cleanup runs', async () => {
    const error = Object.assign(new Error('Synthetic delete failure'), { code: 429 });
    const f = actualPushFixture({
      deleteEvent: async () => {
        throw error;
      },
    });
    try {
      f.eventRepo.remove(f.event.id, 100);
      await expect(
        capturedProcessor({
          id: 'failed-delete',
          name: 'push-event',
          opts: { attempts: 5 },
          attemptsMade: 4,
          data: {
            type: 'push-event',
            userId: 100,
            eventId: f.event.id,
            action: 'delete',
            googleEventId: 'retained-copy',
            calendarId: 'retained-calendar',
          },
        }),
      ).rejects.toBe(error);
      const receipt = f.syncRepo.getRecentLogs(100, 10)[0];
      expect(receipt).toBeDefined();
      expect(PushFailureReceiptCodec.parse(receipt!.details!).payload).toMatchObject({
        action: 'delete',
        googleEventId: 'retained-copy',
        calendarId: 'retained-calendar',
      });
      f.syncRepo.logSync({
        user_id: 100,
        direction: 'pull',
        action: 'delete',
        details: '{"reason":"ordinary_old_record"}',
      });
      f.syncRepo.logSync({ user_id: 100, direction: 'pull', action: 'update', details: 'legacy plain text' });
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      expect(f.syncRepo.getRecentLogs(100, 10)).toHaveLength(1);
      expect(f.notices).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });
});

function failureManager(f: ReturnType<typeof actualPushFixture>) {
  return new GooglePushFailures({
    ...f,
    getUserLang: () => 'en',
    sendMessage: async (_user, text) => {
      f.notices.push(text);
    },
  });
}

describe('explicit repair of a terminal Google push', () => {
  test('uses the installed BullMQ Job.retry API and executes a fresh bounded attempt', async () => {
    let failing = true;
    let calls = 0;
    const error = Object.assign(new Error('Synthetic Google failure'), { code: 429 });
    const f = actualPushFixture({
      updateEvent: async () => {
        calls++;
        if (failing) throw error;
        return { etag: '"recovered"' };
      },
    });
    try {
      const data = { type: 'push-event' as const, userId: 100, eventId: f.event.id, action: 'update' as const };
      await expect(
        capturedProcessor({ id: 'manual-repair', name: 'push-event', data, opts: { attempts: 5 }, attemptsMade: 4 }),
      ).rejects.toBe(error);
      const receipt = f.syncRepo.getRecentLogs(100, 10)[0]!;
      // Real installed Job.retry, with only its Redis script boundary replaced. No Redis service is needed.
      const job = makeGoogleJob(data, { attempts: 5 }, 'manual-repair');
      job.attemptsMade = 5;
      job.attemptsStarted = 5;
      const reprocessJob = mock(async () => {});
      Object.defineProperty(job, 'scripts', { value: { reprocessJob } });
      job.getState = async () => 'failed';
      job.updateData = async (next) => {
        job.data = next;
      };
      const add = mock(async () => job);
      const queue = makeGoogleQueue({ getJob: async () => job, add });
      const failures = failureManager(f);
      const dryRun = await retryFailedGooglePush(queue, f.syncRepo, failures, receipt.id);
      expect(dryRun.applied).toBe(false);
      expect(job.attemptsMade).toBe(5);
      expect(reprocessJob).not.toHaveBeenCalled();
      await retryFailedGooglePush(queue, f.syncRepo, failures, receipt.id, true);
      expect(reprocessJob).toHaveBeenCalledWith(job, 'failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
      expect(job.attemptsMade).toBe(0);
      expect(job.attemptsStarted).toBe(0);
      expect(add).not.toHaveBeenCalled();
      failing = false;
      await capturedProcessor({
        id: job.id!,
        name: job.name,
        data: job.data,
        opts: job.opts,
        attemptsMade: job.attemptsMade,
      });
      expect(calls).toBe(2);
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('synced');
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeString();
      expect(f.notices).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('restores one deleted target from SQLite if Redis no longer retains its failed job', async () => {
    let failing = true;
    const deleteEvent = mock(async () => {
      if (failing) throw Object.assign(new Error('Synthetic delete failure'), { code: 429 });
    });
    const f = actualPushFixture({ deleteEvent });
    try {
      f.eventRepo.remove(f.event.id, 100);
      await expect(
        capturedProcessor({
          id: 'pruned-delete',
          name: 'push-event',
          opts: { attempts: 5 },
          attemptsMade: 4,
          data: {
            type: 'push-event',
            userId: 100,
            eventId: f.event.id,
            action: 'delete',
            googleEventId: 'deleted-target',
            calendarId: 'retained-calendar',
          },
        }),
      ).rejects.toThrow();
      const receipt = f.syncRepo.getRecentLogs(100, 10)[0]!;
      const add = makeQueueAdd();
      await retryFailedGooglePush(
        makeGoogleQueue({ getJob: async () => undefined, add }),
        f.syncRepo,
        failureManager(f),
        receipt.id,
        true,
      );
      expect(add).toHaveBeenCalledTimes(1);
      const [name, data, opts] = add.mock.calls[0]!;
      if (!opts?.jobId) throw new Error('Expected a bounded recovery job with a stable id');
      expect(data).toMatchObject({
        googleEventId: 'deleted-target',
        calendarId: 'retained-calendar',
        failureLogId: receipt.id,
      });
      expect(opts.attempts).toBe(5);
      expect(opts).toMatchObject({ backoff: { type: 'exponential', delay: 5000 } });
      expect(opts.jobId).toBe(`google-push-repair-${receipt.id}`);
      failing = false;
      await capturedProcessor({ id: opts.jobId, name, data, opts, attemptsMade: 0 });
      expect(deleteEvent).toHaveBeenLastCalledWith('retained-calendar', 'deleted-target');
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeString();
    } finally {
      f.db.close();
    }
  });

  test('a repair whose target changed after queueing cannot send or mark the newer event failed', async () => {
    const updateEvent = mock(async () => {
      throw Object.assign(new Error('Synthetic failure'), { code: 429 });
    });
    const f = actualPushFixture({ updateEvent });
    try {
      const data = { type: 'push-event' as const, userId: 100, eventId: f.event.id, action: 'update' as const };
      await expect(
        capturedProcessor({ id: 'stale-repair', name: 'push-event', data, opts: { attempts: 5 }, attemptsMade: 4 }),
      ).rejects.toThrow();
      const receipt = f.syncRepo.getRecentLogs(100, 10)[0]!;
      const add = makeQueueAdd();
      await retryFailedGooglePush(
        makeGoogleQueue({ getJob: async () => undefined, add }),
        f.syncRepo,
        failureManager(f),
        receipt.id,
        true,
      );
      f.eventRepo.update(f.event.id, 100, { title: 'Newer target after operator inspection' });
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      await expect(
        capturedProcessor({
          id: 'new-repair',
          name: 'push-event',
          data: { ...data, failureLogId: receipt.id },
          opts: { attempts: 5 },
          attemptsMade: 0,
        }),
      ).rejects.toThrow('superseded');
      expect(updateEvent).toHaveBeenCalledTimes(1);
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      expect(f.notices).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });
});

describe('terminal push edge cases', () => {
  test('a participant failure changes only that copy and a superseded link is never marked failed', async () => {
    let rejectRequest: (error: Error) => void = () => {};
    const error = Object.assign(new Error('Synthetic participant failure'), { code: 429 });
    let delayed = false;
    const f = actualPushFixture({
      updateEvent: async () => {
        if (delayed)
          return new Promise<never>((_resolve, reject) => {
            rejectRequest = reject;
          });
        throw error;
      },
    });
    try {
      f.participantSyncRepo.upsert(200, f.event.id, { google_event_id: 'guest-copy', sync_status: 'pending_push' });
      const data = {
        type: 'push-participant-event' as const,
        userId: 200,
        eventId: f.event.id,
        action: 'update' as const,
      };
      await expect(
        capturedProcessor({ id: 'guest-failure', name: data.type, data, opts: { attempts: 5 }, attemptsMade: 4 }),
      ).rejects.toBe(error);
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.sync_status).toBe('push_failed');
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      expect(f.syncRepo.getRecentLogs(200, 10)).toHaveLength(1);
      expect(f.syncRepo.getRecentLogs(100, 10)).toHaveLength(0);
      delayed = true;
      const work = capturedProcessor({
        id: 'old-guest-attempt',
        name: data.type,
        data,
        opts: { attempts: 5 },
        attemptsMade: 4,
      });
      await flushPromises();
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'new-guest-copy',
        google_etag: '"new-link"',
        sync_status: 'pending_push',
      });
      rejectRequest(error);
      await expect(work).rejects.toBe(error);
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.sync_status).toBe('pending_push');
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe('new-guest-copy');
      expect(f.notices).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('a manual repair that exhausts its new budget returns to failed without duplicating the notice or receipt', async () => {
    const error = Object.assign(new Error('Still unavailable'), { code: 429 });
    const f = actualPushFixture({
      updateEvent: async () => {
        throw error;
      },
    });
    try {
      const data = { type: 'push-event' as const, userId: 100, eventId: f.event.id, action: 'update' as const };
      await expect(
        capturedProcessor({ id: 'original-budget', name: data.type, data, opts: { attempts: 5 }, attemptsMade: 4 }),
      ).rejects.toBe(error);
      const receipt = f.syncRepo.getRecentLogs(100, 10)[0]!;
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(
          capturedProcessor({
            id: 'explicit-repair-budget',
            name: data.type,
            data: { ...data, failureLogId: receipt.id },
            opts: { attempts: 5 },
            attemptsMade: attempt,
          }),
        ).rejects.toBe(error);
      }
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('push_failed');
      expect(f.syncRepo.getRecentLogs(100, 10)).toHaveLength(1);
      expect(f.notices).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('a direct delete failure records the requested external ID, not a different remaining local link', async () => {
    const error = Object.assign(new Error('Synthetic deletion failure'), { code: 429 });
    const deleteEvent = mock(async () => {
      throw error;
    });
    const f = actualPushFixture({ deleteEvent });
    try {
      await expect(
        capturedProcessor({
          id: 'direct-delete',
          name: 'push-event',
          attemptsMade: 4,
          opts: { attempts: 5 },
          data: {
            type: 'push-event',
            userId: 100,
            eventId: f.event.id,
            action: 'delete',
            googleEventId: 'requested-old-copy',
            calendarId: 'requested-calendar',
          },
        }),
      ).rejects.toBe(error);
      expect(deleteEvent).toHaveBeenCalledWith('requested-calendar', 'requested-old-copy');
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getRecentLogs(100, 10)[0]!.details!).payload).toMatchObject({
        googleEventId: 'requested-old-copy',
        calendarId: 'requested-calendar',
      });
    } finally {
      f.db.close();
    }
  });
});

test('repair while disconnected fails truthfully and can be retried after reconnecting', async () => {
  let failing = true;
  const error = Object.assign(new Error('Synthetic rate limit'), { code: 429 });
  const updateEvent = mock(async () => {
    if (failing) throw error;
    return { etag: '"after-reconnect"' };
  });
  const f = actualPushFixture({ updateEvent });
  try {
    const data = { type: 'push-event' as const, userId: 100, eventId: f.event.id, action: 'update' as const };
    await expect(
      capturedProcessor({ id: 'needs-reconnect', name: data.type, data, opts: { attempts: 5 }, attemptsMade: 4 }),
    ).rejects.toBe(error);
    const receipt = f.syncRepo.getRecentLogs(100, 10)[0]!;
    const repairData = { ...data, failureLogId: receipt.id };
    f.oauthService.getAuthClient.mockImplementation(async () => {
      throw Object.assign(new Error('not connected'), { name: 'GoogleNotConnectedError' });
    });
    await expect(
      capturedProcessor({
        id: 'needs-reconnect',
        name: data.type,
        data: repairData,
        opts: { attempts: 5 },
        attemptsMade: 0,
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('push_failed');
    expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeUndefined();
    expect(updateEvent).toHaveBeenCalledTimes(1);
    f.oauthService.getAuthClient.mockImplementation(async () => new OAuth2Client());
    const retry = mock(async () => {});
    const retained = makeGoogleJob(repairData, { attempts: 5 });
    retained.getState = async () => 'failed';
    retained.updateData = async () => {};
    retained.retry = retry;
    await retryFailedGooglePush(
      makeGoogleQueue({ getJob: async () => retained, add: makeQueueAdd() }),
      f.syncRepo,
      failureManager(f),
      receipt.id,
      true,
    );
    expect(retry).toHaveBeenCalledTimes(1);
    failing = false;
    await capturedProcessor({
      id: 'needs-reconnect',
      name: data.type,
      data: repairData,
      opts: { attempts: 5 },
      attemptsMade: 0,
    });
    expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('synced');
    expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeString();
    expect(f.notices).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

describe('delete repair preserves original target provenance', () => {
  test.each([
    { type: 'push-event', userId: 100 },
    { type: 'push-participant-event', userId: 200 },
  ] as const)('$type never promotes an observed mapping into an ID-less repair', async (copy) => {
    const deleteEvent = mock(async () => {});
    const f = actualPushFixture({ deleteEvent });
    try {
      f.eventRepo.updateSyncFields(f.event.id, {
        google_event_id: 'observed-owner-copy',
        google_calendar_id: 'observed-owner-calendar',
      });
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'observed-participant-copy',
        google_calendar_id: 'observed-participant-calendar',
        sync_status: 'synced',
      });
      const data = { ...copy, eventId: f.event.id, action: 'delete' as const };
      await expect(
        capturedProcessor({ id: 'idless-delete', name: copy.type, data, attemptsMade: 0, opts: { attempts: 5 } }),
      ).rejects.toThrow('no proven original target');
      expect(f.oauthService.getAuthClient).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();

      const row = f.syncRepo.getRecentLogs(copy.userId, 1)[0]!;
      const receipt = PushFailureReceiptCodec.parse(row.details!);
      expect(receipt.payload).toEqual(data);
      expect(receipt.deleteTargetProvenance).toBe('unproven');
      expect(receipt.requiresReconciliation).toBe(true);
      expect(receipt.observedTarget).toEqual({
        provenance: 'unproven_current_binding',
        googleEventId: copy.userId === 100 ? 'observed-owner-copy' : 'observed-participant-copy',
        calendarId: copy.userId === 100 ? 'observed-owner-calendar' : 'observed-participant-calendar',
      });
      const getJob = mock(async () => undefined);
      const add = makeQueueAdd();
      await expect(
        retryFailedGooglePush(makeGoogleQueue({ getJob, add }), f.syncRepo, failureManager(f), row.id, true),
      ).rejects.toThrow('no proven original target');
      expect(getJob).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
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
    'auth',
    'delete',
  ] as const)('participant repair keeps the saved pair when the mapping changes during %s', async (boundary) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleteEvent = mock(async () => {
      if (boundary === 'delete') {
        entered.resolve();
        await release.promise;
      }
    });
    const f = actualPushFixture({ deleteEvent });
    const pending: Promise<unknown>[] = [];
    try {
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'current-copy-before-failure',
        google_calendar_id: 'current-calendar-before-failure',
        sync_status: 'synced',
      });
      const data: GoogleSyncJobData = {
        type: 'push-participant-event',
        userId: 200,
        eventId: f.event.id,
        action: 'delete',
        googleEventId: 'original-copy-to-delete',
        calendarId: 'original-calendar-to-delete',
      };
      const authError = new Error('Synthetic terminal OAuth transport failure');
      f.oauthService.getAuthClient.mockImplementation(async () => {
        throw authError;
      });
      await expect(
        capturedProcessor({ id: 'captured-delete', name: data.type, data, attemptsMade: 4, opts: { attempts: 5 } }),
      ).rejects.toBe(authError);
      const row = f.syncRepo.getRecentLogs(200, 1)[0]!;
      const receipt = PushFailureReceiptCodec.parse(row.details!);
      expect(receipt.payload).toEqual(data);
      expect(receipt.deleteTargetProvenance).toBe('captured_payload');
      expect(receipt.observedTarget?.googleEventId).toBe('current-copy-before-failure');
      expect(deleteEvent).not.toHaveBeenCalled();

      f.oauthService.getAuthClient.mockImplementation(async () => {
        if (boundary === 'auth') {
          entered.resolve();
          await release.promise;
        }
        return new OAuth2Client();
      });
      const add = makeQueueAdd();
      await retryFailedGooglePush(
        makeGoogleQueue({ getJob: async () => undefined, add }),
        f.syncRepo,
        failureManager(f),
        row.id,
        true,
      );
      const [name, repaired, opts] = add.mock.calls[0]!;
      expect(repaired).toMatchObject({ ...data, failureLogId: row.id });
      const repairing = capturedProcessor({
        id: opts!.jobId!,
        name,
        data: repaired,
        opts,
        attemptsMade: 0,
      });
      pending.push(repairing);
      await awaitOperationBoundary(entered.promise, repairing);
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'replacement-copy-after-enqueue',
        google_calendar_id: 'replacement-calendar-after-enqueue',
        sync_status: 'synced',
      });
      release.resolve();
      if (boundary === 'auth') {
        await expect(repairing).rejects.toThrow('does not match the current target');
        expect(deleteEvent).not.toHaveBeenCalled();
        expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(row.id)!.details!).resolvedAt).toBeUndefined();
      } else {
        await repairing;
        expect(deleteEvent).toHaveBeenCalledWith('original-calendar-to-delete', 'original-copy-to-delete');
        expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(row.id)!.details!).resolvedAt).toBeString();
      }
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe(
        'replacement-copy-after-enqueue',
      );
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
      f.db.close();
    }
  });

  test('a legacy receipt without original-target provenance remains readable but cannot be replayed', async () => {
    const error = new Error('Synthetic terminal OAuth transport failure');
    const deleteEvent = mock(async () => {});
    const f = actualPushFixture({ deleteEvent });
    try {
      f.oauthService.getAuthClient.mockImplementation(async () => {
        throw error;
      });
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'delete',
        googleEventId: 'original-copy',
        calendarId: 'original-calendar',
      };
      await expect(
        capturedProcessor({ id: 'legacy-receipt', name: data.type, data, attemptsMade: 4, opts: { attempts: 5 } }),
      ).rejects.toBe(error);
      const row = f.syncRepo.getRecentLogs(100, 1)[0]!;
      const receipt = PushFailureReceiptCodec.parse(row.details!);
      f.db.run('UPDATE sync_log SET details = ? WHERE id = ?', [
        JSON.stringify({ ...receipt, deleteTargetProvenance: undefined }),
        row.id,
      ]);
      const getJob = mock(async () => undefined);
      const add = makeQueueAdd();
      await expect(
        retryFailedGooglePush(makeGoogleQueue({ getJob, add }), f.syncRepo, failureManager(f), row.id, true),
      ).rejects.toThrow('no proven original target');
      expect(getJob).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(row.id)!.details!).resolvedAt).toBeUndefined();
    } finally {
      f.db.close();
    }
  });
});

interface PublicDeleteScenario {
  label: string;
  via: 'ai' | 'service';
  notifier: boolean;
  ownerPush: boolean;
  participantPush: boolean;
  source: 'known' | 'unknown' | 'fresh';
}

function publicDeleteFixture(scenario: PublicDeleteScenario) {
  const { db, ctx } = createEventToolFixture();
  try {
    const participantId = 200;
    ctx.userRepo.create({ telegram_id: participantId, timezone: 'UTC' });
    const eventRepo = new EventRepository(db);
    const syncRepo = new GoogleSyncRepository(db);
    syncRepo.upsertSyncState(USER_ID, 'calendar');
    syncRepo.upsertSyncState(participantId, 'calendar');
    const participantRepo = new ParticipantRepository(db);
    const participantSyncRepo = new ParticipantGoogleSyncRepository(db);
    const calendarRepo = new GoogleCalendarRepository(db);
    const event = eventRepo.create({
      user_id: USER_ID,
      title: 'Synthetic captured deletion',
      start_at: '2027-01-01T10:00:00Z',
      timezone: 'UTC',
    });
    eventRepo.updateSyncFields(event.id, {
      ...(scenario.source === 'fresh' ? {} : { google_event_id: 'original-owner-copy' }),
      ...(scenario.source === 'known' ? { google_calendar_id: 'original-owner-calendar' } : {}),
      sync_status: scenario.source === 'fresh' ? 'pending_push' : 'synced',
    });
    // This non-declined copy must survive the dispatch ownership split too.
    participantRepo.add(event.id, participantId, 'maybe');
    participantSyncRepo.upsert(participantId, event.id, {
      google_event_id: 'original-participant-copy',
      google_calendar_id: 'original-participant-calendar',
      sync_status: 'synced',
    });
    const deleteEvent = mock(async (_calendarId: string, _eventId: string) => {});
    const oauthService = { getAuthClient: mock(async (_userId: number) => new OAuth2Client()) };
    const syncNotice = mock(async () => {});
    const add = makeQueueAdd();
    const queue = makeGoogleQueue({ add });
    createGoogleSyncQueue({
      db,
      eventRepo,
      syncRepo,
      participantSyncRepo,
      calendarRepo,
      config: makeConfig({ PUBLIC_DOMAIN: 'https://example.invalid' }),
      redisUrl: 'redis://localhost:6379',
      oauthService: makeOAuthService(oauthService),
      createCalendarApi: () =>
        makeGoogleApi({
          deleteEvent,
          findBotEventCopies: async () => [],
          insertEvent: async () => ({ id: 'fresh-owner-copy', etag: '"fresh"' }),
        }),
      sendMessage: syncNotice,
    });
    const notifyUser = mock(async () => {});
    const notifier = new EventChangeNotifier({
      eventRepo,
      participantRepo,
      participantSyncRepo,
      editProposalRepo: new EditProposalRepository(db),
      invitationRepo: new InvitationRepository(db),
      materializer: new ReminderMaterializer(
        new EventReminderRepository(db),
        new NotificationPreferencesRepository(db),
      ),
      syncQueue: queue,
      notifyUser,
      editMessage: async () => {},
      getUserLang: () => 'en',
    });
    const eventService = new EventService({
      eventRepo,
      participantRepo,
      changeNotifier: scenario.notifier ? notifier : undefined,
    });
    const context = {
      ...ctx,
      toolOrigin: 'intent_workflow' as const,
      participantRepo,
      eventService,
      google: {
        googleCalendarRepo: calendarRepo,
        ...(scenario.ownerPush ? { schedulePush: createPushScheduler(syncRepo, eventRepo, queue) } : {}),
        ...(scenario.participantPush
          ? { scheduleParticipantPush: createParticipantPushScheduler(syncRepo, participantSyncRepo, queue) }
          : {}),
      },
    };
    return {
      db,
      context,
      eventRepo,
      syncRepo,
      participantSyncRepo,
      event,
      deleteEvent,
      oauthService,
      add,
      notifyUser,
      syncNotice,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function drainPublicDeletion(
  f: ReturnType<typeof publicDeleteFixture>,
  scenario: PublicDeleteScenario,
): Promise<void> {
  const jobs = f.add.mock.calls.map(([, data]) => data);
  expect(jobs.filter((data) => data.type === 'push-event')).toHaveLength(1);
  expect(jobs.filter((data) => data.type === 'push-participant-event')).toHaveLength(1);
  for (const [index, data] of jobs.entries()) {
    const job = { id: `captured-delete-${index}`, name: data.type, data, attemptsMade: 0 };
    if (data.type === 'push-event' && scenario.source === 'unknown') {
      expect(data.googleEventId).toBe('original-owner-copy');
      expect(data.calendarId).toBeUndefined();
      const authCalls = f.oauthService.getAuthClient.mock.calls.length;
      await expect(capturedProcessor(job)).rejects.toThrow('no proven original target');
      expect(f.oauthService.getAuthClient).toHaveBeenCalledTimes(authCalls);
      const row = f.syncRepo.getRecentLogs(USER_ID, 1)[0]!;
      expect(PushFailureReceiptCodec.parse(row.details!)).toMatchObject({
        payload: { googleEventId: 'original-owner-copy' },
        deleteTargetProvenance: 'unproven',
        requiresReconciliation: true,
      });
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      expect(f.syncRepo.getLogById(row.id)?.details).toBe(row.details);
    } else {
      await capturedProcessor(job);
    }
  }
  expect(f.deleteEvent).toHaveBeenCalledWith('original-participant-calendar', 'original-participant-copy');
  if (scenario.source === 'unknown') {
    expect(f.deleteEvent).toHaveBeenCalledTimes(1);
  } else {
    const calendarId = scenario.source === 'fresh' ? 'primary' : 'original-owner-calendar';
    const eventId = scenario.source === 'fresh' ? 'fresh-owner-copy' : 'original-owner-copy';
    expect(f.deleteEvent).toHaveBeenCalledWith(calendarId, eventId);
    expect(f.deleteEvent).toHaveBeenCalledTimes(2);
  }
}

const publicDeleteScenarios: PublicDeleteScenario[] = [
  { label: 'AI composed', via: 'ai', notifier: true, ownerPush: true, participantPush: true, source: 'known' },
  {
    label: 'AI owner-only capability',
    via: 'ai',
    notifier: true,
    ownerPush: true,
    participantPush: false,
    source: 'known',
  },
  {
    label: 'AI participant-only capability',
    via: 'ai',
    notifier: true,
    ownerPush: false,
    participantPush: true,
    source: 'known',
  },
  { label: 'AI notifier-only', via: 'ai', notifier: true, ownerPush: false, participantPush: false, source: 'known' },
  { label: 'AI without notifier', via: 'ai', notifier: false, ownerPush: true, participantPush: true, source: 'known' },
  {
    label: 'non-AI notifier',
    via: 'service',
    notifier: true,
    ownerPush: false,
    participantPush: false,
    source: 'known',
  },
  {
    label: 'unknown historical calendar',
    via: 'ai',
    notifier: true,
    ownerPush: true,
    participantPush: true,
    source: 'unknown',
  },
  {
    label: 'confirmed fresh create',
    via: 'ai',
    notifier: true,
    ownerPush: true,
    participantPush: true,
    source: 'fresh',
  },
];

test.each(publicDeleteScenarios)('$label has one dispatch owner per Google copy', async (scenario) => {
  const f = publicDeleteFixture(scenario);
  try {
    if (scenario.source === 'fresh') {
      const data: GoogleSyncJobData = { type: 'push-event', userId: USER_ID, eventId: f.event.id, action: 'create' };
      await capturedProcessor({ id: 'fresh-create', name: data.type, data, attemptsMade: 0 });
      expect(f.eventRepo.findById(f.event.id, USER_ID)?.google_calendar_id).toBe('primary');
    }
    if (scenario.via === 'ai') {
      expect((await handleDeleteEvent(f.context, { event_id: f.event.id })).success).toBe(true);
    } else {
      expect(f.context.eventService.deleteEvent(f.event.id, USER_ID)).toBe(true);
    }
    await flushPromises();
    expect(f.eventRepo.findById(f.event.id, USER_ID)).toBeNull();
    expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)).toBeNull();
    expect(f.notifyUser).toHaveBeenCalledTimes(scenario.notifier ? 1 : 0);
    await drainPublicDeletion(f, scenario);
  } finally {
    await flushPromises();
    f.db.close();
  }
});

const UnavailableDeleteReceiptCodec = jsonCodec(
  z.object({
    kind: z.literal('google_delete_reconciliation'),
    reason: z.literal('connection_unavailable'),
    attemptPhase: z.literal('not_started'),
    requiresReconciliation: z.literal(true),
    jobId: z.string(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    deleteTargetProvenance: z.literal('captured_payload'),
    payload: z.object({
      type: z.enum(['push-event', 'push-participant-event']),
      userId: z.number(),
      eventId: z.number(),
      action: z.literal('delete'),
      googleEventId: z.string(),
      calendarId: z.string(),
    }),
  }),
);

test.each([
  ['owner', 'revoked'],
  ['participant', 'revoked'],
  ['owner', 'missing'],
  ['participant', 'missing'],
] as const)('public delete retains %s target while connection is %s', async (target, availability) => {
  const f = publicDeleteFixture({
    label: 'Unavailable original connection',
    via: 'ai',
    notifier: true,
    ownerPush: true,
    participantPush: true,
    source: 'known',
  });
  try {
    const userId = target === 'owner' ? USER_ID : 200;
    if (availability === 'revoked') f.syncRepo.markRevoked(userId);
    else f.syncRepo.deleteSyncState(userId);
    const unavailable = Object.assign(new Error('Synthetic unavailable Google connection'), {
      name: availability === 'revoked' ? 'GoogleTokenRevokedError' : 'GoogleNotConnectedError',
    });
    f.oauthService.getAuthClient.mockImplementation(async (requestedUserId: number) => {
      if (requestedUserId === userId) throw unavailable;
      return new OAuth2Client();
    });
    expect((await handleDeleteEvent(f.context, { event_id: f.event.id })).success).toBe(true);
    await flushPromises();
    expect(f.eventRepo.findById(f.event.id, USER_ID)).toBeNull();
    expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)).toBeNull();
    const jobs = f.add.mock.calls.map(([, data]) => data);
    expect(jobs.filter((data) => data.type === 'push-event')).toHaveLength(1);
    expect(jobs.filter((data) => data.type === 'push-participant-event')).toHaveLength(1);
    const data = jobs.find((job) => job.userId === userId)!;
    expect(data).toMatchObject({
      action: 'delete',
      googleEventId: `original-${target}-copy`,
      calendarId: `original-${target}-calendar`,
    });
    await capturedProcessor({ id: 'unavailable-delete', name: data.type, data, attemptsMade: 0 });
    expect(f.deleteEvent).not.toHaveBeenCalled();
    expect(f.syncNotice).not.toHaveBeenCalled();
    const row = f.syncRepo.getRecentLogs(userId, 1)[0]!;
    expect(UnavailableDeleteReceiptCodec.parse(row.details!).payload).toEqual(data);
    const getJob = mock(async () => undefined);
    const add = makeQueueAdd();
    await expect(
      retryFailedGooglePush(
        makeGoogleQueue({ getJob, add }),
        f.syncRepo,
        new GooglePushFailures({ ...f, sendMessage: f.syncNotice }),
        row.id,
        true,
      ),
    ).rejects.toThrow('No Google push failure receipt');
    expect(getJob).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
    f.syncRepo.pruneOldLogs(30);
    expect(f.syncRepo.getLogById(row.id)?.details).toBe(row.details);
    const other = jobs.find((job) => job.userId !== userId)!;
    await capturedProcessor({ id: 'available-other-delete', name: other.type, data: other, attemptsMade: 0 });
    expect(f.deleteEvent).toHaveBeenCalledTimes(1);
    expect(f.deleteEvent).toHaveBeenCalledWith(other.calendarId, other.googleEventId);
  } finally {
    await flushPromises();
    f.db.close();
  }
});
