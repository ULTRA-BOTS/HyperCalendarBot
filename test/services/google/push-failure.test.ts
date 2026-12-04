import { Database } from 'bun:sqlite';
import { describe, expect, mock, test } from 'bun:test';
import { type JobsOptions, UnrecoverableError } from 'bullmq';
import { OAuth2Client } from 'google-auth-library';
import type { EnvConfig } from '../../../src/config/env.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GooglePushRepository } from '../../../src/database/repositories/google-push.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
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
import {
  GooglePushAckReceiptCodec,
  GooglePushInvalidGenerationInputCodec,
  GooglePushReconciliationReceiptCodec,
} from '../../helpers/google-push-receipts.ts';
import { expectSupersededDeleteRetained, expectUncertainPushRetained } from '../../helpers/google-push-uncertainty.ts';
import { makeGoogleApi, makeGoogleJob, makeGoogleQueue } from '../../helpers/google-sync-mocks.ts';
import { awaitOperationBoundary } from '../../helpers/held-operation.ts';
import { mockBullmq } from '../../helpers/mock-bullmq.ts';
import { flushPromises } from '../../helpers/mock-context.ts';
import { createEventToolFixture, USER_ID } from '../ai/tool-handlers/events-fixtures.ts';

type JobProcessor = (job: {
  id: string;
  name: string;
  /** Redis is an untrusted serialized boundary even when producers are typed. */
  data: unknown;
  attemptsMade: number;
  opts?: { attempts?: number };
}) => Promise<void>;
let capturedProcessor: JobProcessor = async () => {};
const mockQueueAdd = mock(async (_name: string, _data: GoogleSyncJobData) => ({ id: 'synthetic-job' }));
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
  const wiring = createGoogleSyncQueue({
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
  return {
    db,
    eventRepo,
    syncRepo,
    participantSyncRepo,
    event,
    notices,
    oauthService,
    queue: wiring.queue,
    syncService: wiring.syncService,
  };
}

function expectReconnectedDeletionReceipts(sync: GoogleSyncRepository, userId: number): void {
  const allReceipts = sync.getRecentLogs(userId, 10);
  const changedBinding = allReceipts.find((row) => row.details?.includes('deletion_binding_changed'));
  expect(changedBinding?.google_event_id).toBe(
    userId === USER_ID ? 'replacement-owner-copy' : 'replacement-participant-copy',
  );
  expect(GooglePushAckReceiptCodec.parse(changedBinding!.details!)).toMatchObject({
    connectionGeneration: 1,
    originalConnectionGeneration: 0,
    requiresReconciliation: true,
  });
  const receipts = allReceipts.filter((row) => row.details?.includes('google_push_reconciliation'));
  expect(receipts).toHaveLength(2);
  for (const receipt of receipts) {
    expect(GooglePushReconciliationReceiptCodec.parse(receipt.details!)).toMatchObject({
      kind: 'google_push_reconciliation',
      reason: 'connection_changed',
      attemptPhase: 'not_started',
      payload: {
        connectionGeneration: 0,
        googleEventId: userId === USER_ID ? 'original-owner-copy' : 'original-participant-copy',
        calendarId: userId === USER_ID ? 'original-owner-calendar' : 'original-participant-calendar',
      },
    });
  }
}

type DeleteCaptureScenario = 'existing_participant_binding' | 'new_participant_binding' | 'owner_binding';

function expectLearnedDeletionTarget(
  scenario: DeleteCaptureScenario,
  queued: GoogleSyncJobData[],
  sync: GoogleSyncRepository,
  participantId: number,
  creatingUser: number,
  ownerCreate: boolean,
): void {
  const learned = queued.filter((data) => data.googleEventId === 'confirmed-during-enqueue');
  if (scenario === 'new_participant_binding') {
    expect(learned).toEqual([]);
    const retained = sync
      .getRecentLogs(participantId, 10)
      .find((row) => row.details?.includes('deletion_binding_changed'));
    expect(retained?.google_event_id).toBe('confirmed-during-enqueue');
    expect(GooglePushAckReceiptCodec.parse(retained!.details!)).toMatchObject({
      outcome: 'deletion_binding_changed',
      requiresReconciliation: true,
      connectionGeneration: 0,
      originalConnectionGeneration: 0,
      calendarId: 'primary',
    });
  } else {
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatchObject({
      action: 'delete',
      userId: creatingUser,
      connectionGeneration: 0,
      calendarId: ownerCreate ? 'original-owner-calendar' : 'original-participant-calendar',
    });
  }
}

function expectDeleteFailureReceipt(
  sync: GoogleSyncRepository,
  userId: number,
  code: number,
  notices: string[],
  calendarId: string,
  googleEventId: string,
): void {
  const failures = sync.getRecentLogs(userId, 20).filter((row) => row.details?.includes('"kind":"push_failed"'));
  if (code === 410) {
    expect(failures).toEqual([]);
    expect(notices).toEqual([]);
    return;
  }
  expect(failures).toHaveLength(1);
  expect(notices).toHaveLength(1);
  const receipt = PushFailureReceiptCodec.parse(failures[0]!.details!);
  expect(receipt).toMatchObject({
    code: 404,
    attempts: 5,
    superseded: false,
    payload: { action: 'delete', connectionGeneration: 0, calendarId, googleEventId },
  });
  expect(receipt.resolvedAt).toBeUndefined();
}

describe('delete access failures preserve the original Google target', () => {
  function deletionFixture(type: 'push-event' | 'push-participant-event', code: number) {
    const error = Object.assign(new Error('Synthetic Google delete response'), { code });
    const deleteEvent = mock(async (_calendarId: string, _eventId: string) => {
      throw error;
    });
    const f = actualPushFixture({ deleteEvent });
    const userId = type === 'push-event' ? 100 : 200;
    f.syncRepo.upsertSyncState(userId, 'synthetic-scope');
    f.eventRepo.updateSyncFields(f.event.id, {
      google_event_id: 'original-copy',
      google_calendar_id: 'shared-calendar',
    });
    f.participantSyncRepo.upsert(200, f.event.id, {
      google_event_id: 'original-copy',
      google_calendar_id: 'shared-calendar',
      sync_status: 'synced',
    });
    const data: GoogleSyncJobData = {
      type,
      userId,
      eventId: f.event.id,
      action: 'delete',
      connectionGeneration: 0,
      ...(type === 'push-participant-event' ? { googleEventId: 'original-copy', calendarId: 'shared-calendar' } : {}),
    };
    return { ...f, error, deleteEvent, userId, data };
  }

  test.each([
    'push-event',
    'push-participant-event',
  ] as const)('%s 404 stays failed without unlinking or confirming deletion', async (type) => {
    const f = deletionFixture(type, 404);
    try {
      await expect(
        capturedProcessor({
          id: 'access-unknown-delete',
          name: type,
          data: f.data,
          attemptsMade: 4,
          opts: { attempts: 5 },
        }),
      ).rejects.toBe(f.error);
      expect(f.deleteEvent).toHaveBeenCalledWith('shared-calendar', 'original-copy');
      expect(f.eventRepo.findById(f.event.id, 100)?.google_event_id).toBe('original-copy');
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe('original-copy');
      expectDeleteFailureReceipt(f.syncRepo, f.userId, 404, f.notices, 'shared-calendar', 'original-copy');
      expect(f.syncRepo.getRecentLogs(f.userId, 20).some((row) => row.details === 'participant_sync')).toBe(false);
    } finally {
      f.db.close();
    }
  });

  test.each([
    'push-event',
    'push-participant-event',
  ] as const)('%s 410 confirms the saved copy is already deleted', async (type) => {
    const f = deletionFixture(type, 410);
    try {
      await capturedProcessor({ id: 'already-deleted', name: type, data: f.data, attemptsMade: 0 });
      expect(f.deleteEvent).toHaveBeenCalledWith('shared-calendar', 'original-copy');
      if (type === 'push-event') expect(f.eventRepo.findById(f.event.id, 100)).toBeNull();
      else expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)).toBeNull();
      expectDeleteFailureReceipt(f.syncRepo, f.userId, 410, f.notices, 'shared-calendar', 'original-copy');
    } finally {
      f.db.close();
    }
  });
});

describe('versioned owner pushes through the scheduler and actual serial worker', () => {
  test.each([false, true])('queue drain preserves an edit during create (%s)', async (editDuringCreate) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const queued: GoogleSyncJobData[] = [];
    let titleInGoogle = '';
    let placeInGoogle = '';
    let insertCount = 0;
    let updateCount = 0;
    const f = actualPushFixture({
      findBotEventCopies: async () => [],
      insertEvent: async (_calendarId, event) => {
        insertCount++;
        entered.resolve();
        await release.promise;
        titleInGoogle = event.summary ?? '';
        placeInGoogle = event.location ?? '';
        return { id: 'queue-confirmed-copy', etag: '"created"' };
      },
      updateEvent: async (_calendarId, googleEventId, event) => {
        expect(googleEventId).toBe('queue-confirmed-copy');
        updateCount++;
        titleInGoogle = event.summary ?? '';
        placeInGoogle = event.location ?? '';
        return { id: googleEventId, etag: '"updated"' };
      },
    });
    mockQueueAdd.mockImplementation(async (_name, data) => {
      queued.push(data);
      return { id: 'synthetic-job' };
    });
    const pendingOperations: Promise<unknown>[] = [];
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.update(f.event.id, 100, { location: 'Original place' });
      const schedule = createPushScheduler(f.syncRepo, f.eventRepo, f.queue);
      await schedule(100, f.event.id, 'create');
      const firstData = queued.shift()!;
      const first = capturedProcessor({
        id: 'serial-create',
        name: firstData.type,
        data: firstData,
        attemptsMade: 0,
        opts: { attempts: 5 },
      });
      pendingOperations.push(first);
      await awaitOperationBoundary(entered.promise, first);
      if (editDuringCreate) {
        f.eventRepo.update(f.event.id, 100, { title: 'Changed while create was in flight', location: 'Changed place' });
        await schedule(100, f.event.id, 'update');
        expect(queued).toHaveLength(1);
      }
      release.resolve();
      await first;
      if (editDuringCreate) expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      for (const [index, data] of queued.entries()) {
        await capturedProcessor({
          id: `serial-followup-${index}`,
          name: data.type,
          data,
          attemptsMade: 0,
          opts: { attempts: 5 },
        });
      }
      expect(titleInGoogle).toBe(editDuringCreate ? 'Changed while create was in flight' : 'Synthetic event');
      expect(placeInGoogle).toBe(editDuringCreate ? 'Changed place' : 'Original place');
      expect(f.eventRepo.findById(f.event.id, 100)).toMatchObject({
        google_event_id: 'queue-confirmed-copy',
        sync_status: 'synced',
      });
      expect(insertCount).toBe(1);
      expect(updateCount).toBe(editDuringCreate ? 1 : 0);
      expect(f.notices).toEqual([]);
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
      f.db.close();
    }
  });
});

describe('owner deletion through the tool, notifier and actual worker', () => {
  test('a reconnect during participant enqueue cannot rebind any downstream deletion target', async () => {
    const { db, ctx } = createEventToolFixture();
    const events = new EventRepository(db);
    const sync = new GoogleSyncRepository(db);
    const calendars = new GoogleCalendarRepository(db);
    const participants = new ParticipantRepository(db);
    const copies = new ParticipantGoogleSyncRepository(db);
    const participantId = 200;
    ctx.userRepo.create({ telegram_id: participantId, timezone: 'UTC' });
    const event = ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Delete with an intervening reconnect',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'UTC',
    });
    events.updateSyncFields(event.id, {
      google_event_id: 'original-owner-copy',
      google_calendar_id: 'original-owner-calendar',
    });
    participants.add(event.id, participantId, 'accepted');
    copies.upsert(participantId, event.id, {
      google_event_id: 'original-participant-copy',
      google_calendar_id: 'original-participant-calendar',
      sync_status: 'synced',
    });
    for (const userId of [USER_ID, participantId]) sync.upsertSyncState(userId, 'synthetic-scope');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const queued: GoogleSyncJobData[] = [];
    const getAuthClient = mock(async () => new OAuth2Client());
    const deleteEvent = mock(async () => {});
    let held = false;
    mockQueueAdd.mockImplementation(async (_name, data) => {
      queued.push(data);
      if (!held && data.type === 'push-participant-event') {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return { id: 'synthetic-job' };
    });
    const pendingOperations: Promise<unknown>[] = [];
    try {
      const { queue, changeNotifier } = createGoogleSyncQueue({
        db,
        eventRepo: events,
        syncRepo: sync,
        calendarRepo: calendars,
        participantSyncRepo: copies,
        config: makeConfig({}),
        redisUrl: 'redis://localhost:6379',
        oauthService: makeOAuthService({ getAuthClient }),
        createCalendarApi: () => makeGoogleApi({ deleteEvent }),
        sendMessage: async () => {},
        changeNotifierDeps: {
          participantRepo: participants,
          participantSyncRepo: copies,
          editProposalRepo: new EditProposalRepository(db),
          invitationRepo: new InvitationRepository(db),
          materializer: new ReminderMaterializer(
            new EventReminderRepository(db),
            new NotificationPreferencesRepository(db),
          ),
          notifyUser: async () => {},
          editMessage: async () => {},
          getUserLang: () => 'en',
          getUserName: () => 'Synthetic user',
        },
      });
      const deleting = handleDeleteEvent(
        {
          ...ctx,
          toolOrigin: 'intent_workflow',
          participantRepo: participants,
          eventService: new EventService({ eventRepo: events, changeNotifier }),
          google: {
            googleCalendarRepo: calendars,
            getConnectionGeneration: (userId) => sync.getConnectionGeneration(userId),
            schedulePush: createPushScheduler(sync, events, queue),
            scheduleParticipantPush: createParticipantPushScheduler(sync, copies, queue),
          },
        },
        { event_id: event.id },
      );
      pendingOperations.push(deleting);
      await awaitOperationBoundary(entered.promise, deleting);
      for (const userId of [USER_ID, participantId]) {
        ctx.userRepo.updateGoogleToken(userId, 'synthetic-replacement-connection');
      }
      events.updateSyncFields(event.id, {
        google_event_id: 'replacement-owner-copy',
        google_calendar_id: 'replacement-owner-calendar',
      });
      copies.upsert(participantId, event.id, {
        google_event_id: 'replacement-participant-copy',
        google_calendar_id: 'replacement-participant-calendar',
        sync_status: 'synced',
      });
      release.resolve();
      expect((await deleting).success).toBe(true);
      await flushPromises();
      expect(queued).toHaveLength(4);
      for (const [index, data] of queued.entries()) {
        expect(data).toMatchObject({
          connectionGeneration: 0,
          action: 'delete',
          calendarId: data.userId === USER_ID ? 'original-owner-calendar' : 'original-participant-calendar',
          googleEventId: data.userId === USER_ID ? 'original-owner-copy' : 'original-participant-copy',
        });
        await expect(
          capturedProcessor({
            id: `captured-delete-${index}`,
            name: data.type,
            data,
            attemptsMade: 0,
            opts: { attempts: 5 },
          }),
        ).rejects.toThrow('replacement account');
      }
      expect(getAuthClient).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(events.findById(event.id, USER_ID)).toBeNull();
      expect(copies.getByUserAndEvent(participantId, event.id)).toBeNull();
      for (const userId of [USER_ID, participantId]) expectReconnectedDeletionReceipts(sync, userId);
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      await flushPromises();
      mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
      db.close();
    }
  });

  test.each([
    404, 410,
  ])('duplicate captured owner delete distinguishes Google %s from proved absence', async (goneCode) => {
    const { db, ctx } = createEventToolFixture();
    const events = new EventRepository(db);
    const sync = new GoogleSyncRepository(db);
    const calendars = new GoogleCalendarRepository(db);
    const event = ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Delete once',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'UTC',
    });
    events.updateSyncFields(event.id, {
      google_event_id: 'captured-delete-copy',
      google_calendar_id: 'captured-calendar',
    });
    sync.upsertSyncState(USER_ID, 'synthetic-scope');
    const queued: GoogleSyncJobData[] = [];
    const notices: string[] = [];
    let calls = 0;
    mockQueueAdd.mockImplementation(async (_name, data) => {
      queued.push(data);
      return { id: 'synthetic-job' };
    });
    try {
      const { queue, changeNotifier } = createGoogleSyncQueue({
        db,
        eventRepo: events,
        syncRepo: sync,
        calendarRepo: calendars,
        participantSyncRepo: new ParticipantGoogleSyncRepository(db),
        config: makeConfig({}),
        redisUrl: 'redis://localhost:6379',
        oauthService: makeOAuthService({ getAuthClient: async () => new OAuth2Client() }),
        createCalendarApi: () =>
          makeGoogleApi({
            deleteEvent: async (calendarId, googleEventId) => {
              expect([calendarId, googleEventId]).toEqual(['captured-calendar', 'captured-delete-copy']);
              if (calls++ > 0) throw Object.assign(new Error('Synthetic delete response'), { code: goneCode });
            },
          }),
        sendMessage: async (_userId, text) => {
          notices.push(text);
        },
        changeNotifierDeps: {
          participantRepo: new ParticipantRepository(db),
          participantSyncRepo: new ParticipantGoogleSyncRepository(db),
          editProposalRepo: new EditProposalRepository(db),
          invitationRepo: new InvitationRepository(db),
          materializer: new ReminderMaterializer(
            new EventReminderRepository(db),
            new NotificationPreferencesRepository(db),
          ),
          notifyUser: async (_userId, text) => {
            notices.push(text);
          },
          editMessage: async () => {},
          getUserLang: () => 'en',
          getUserName: () => 'Synthetic user',
        },
      });
      const result = await handleDeleteEvent(
        {
          ...ctx,
          toolOrigin: 'intent_workflow',
          eventService: new EventService({ eventRepo: events, changeNotifier }),
          google: {
            googleCalendarRepo: calendars,
            getConnectionGeneration: (userId) => sync.getConnectionGeneration(userId),
            schedulePush: createPushScheduler(sync, events, queue),
          },
        },
        { event_id: event.id },
      );
      await flushPromises();
      expect(result.success).toBe(true);
      expect(queued).toHaveLength(2);
      for (const [index, data] of queued.entries()) {
        expect(data).toMatchObject({
          type: 'push-event',
          action: 'delete',
          connectionGeneration: 0,
          calendarId: 'captured-calendar',
          googleEventId: 'captured-delete-copy',
        });
        const pending = capturedProcessor({
          id: `owner-delete-${index}`,
          name: data.type,
          data,
          attemptsMade: 4,
          opts: { attempts: 5 },
        });
        if (index > 0 && goneCode === 404) await expect(pending).rejects.toMatchObject({ code: 404 });
        else await pending;
      }
      expect(calls).toBe(2);
      expectDeleteFailureReceipt(sync, USER_ID, goneCode, notices, 'captured-calendar', 'captured-delete-copy');
      expect(events.findById(event.id, USER_ID)).toBeNull();
    } finally {
      mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
      db.close();
    }
  });
});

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
            data: { type: 'push-event', connectionGeneration: 0, userId: 100, eventId: f.event.id, action: 'update' },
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
      expect(details.payload).toMatchObject({
        type: 'push-event',
        connectionGeneration: 0,
        userId: 100,
        eventId: f.event.id,
        action: 'update',
      });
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
        data: { type: 'push-event', connectionGeneration: 0, userId: 100, eventId: f.event.id, action: 'update' },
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
            connectionGeneration: 0,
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
      expect(PushFailureReceiptCodec.parse(receipt!.details!).localVersion).toMatchObject({
        connectionGeneration: 0,
        revision: expect.any(Number),
        bindingGeneration: expect.any(Number),
      });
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
  test('participant repair refuses a replacement account before touching Redis', async () => {
    const f = actualPushFixture({
      updateEvent: async () => {
        throw Object.assign(new Error('Synthetic failed participant write'), { code: 429 });
      },
    });
    try {
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'original-participant-target',
        google_calendar_id: 'original-calendar',
        google_etag: '"original"',
        sync_status: 'pending_push',
      });
      const data: GoogleSyncJobData = {
        type: 'push-participant-event',
        userId: 200,
        eventId: f.event.id,
        action: 'update',
        connectionGeneration: 0,
      };
      await expect(
        capturedProcessor({
          id: 'original-participant-failure',
          name: data.type,
          data,
          attemptsMade: 4,
          opts: { attempts: 5 },
        }),
      ).rejects.toThrow('Synthetic failed participant write');
      const receipt = f.syncRepo.getRecentLogs(200, 1)[0]!;
      new UserRepository(f.db).updateGoogleToken(200, 'synthetic-replacement-account');
      const add = makeQueueAdd();
      const getJob = mock(async () => undefined);
      await expect(
        retryFailedGooglePush(makeGoogleQueue({ getJob, add }), f.syncRepo, failureManager(f), receipt.id, true),
      ).rejects.toThrow('original Google connection');
      expect(getJob).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeUndefined();
    } finally {
      f.db.close();
    }
  });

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
      const data = {
        type: 'push-event' as const,
        connectionGeneration: 0,
        userId: 100,
        eventId: f.event.id,
        action: 'update' as const,
      };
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
            connectionGeneration: 0,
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
      const data = {
        type: 'push-event' as const,
        connectionGeneration: 0,
        userId: 100,
        eventId: f.event.id,
        action: 'update' as const,
      };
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
        connectionGeneration: 0,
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
      const data = {
        type: 'push-event' as const,
        connectionGeneration: 0,
        userId: 100,
        eventId: f.event.id,
        action: 'update' as const,
      };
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
            connectionGeneration: 0,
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

test('repair after temporary credential unavailability can resume only the unchanged connection', async () => {
  let failing = true;
  const error = Object.assign(new Error('Synthetic rate limit'), { code: 429 });
  const updateEvent = mock(async () => {
    if (failing) throw error;
    return { etag: '"after-reconnect"' };
  });
  const f = actualPushFixture({ updateEvent });
  try {
    const data = {
      type: 'push-event' as const,
      connectionGeneration: 0,
      userId: 100,
      eventId: f.event.id,
      action: 'update' as const,
    };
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

describe('versioned receipts and legacy queue boundaries', () => {
  test('a completed old-account direct delete retains its confirmed disposition', async () => {
    let replace = () => {};
    let deletes = 0;
    const f = actualPushFixture({
      deleteEvent: async () => {
        deletes++;
        replace();
      },
    });
    replace = () => new UserRepository(f.db).updateGoogleToken(100, 'synthetic-replacement');
    try {
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'delete',
        connectionGeneration: 0,
        googleEventId: 'original-delete-target',
        calendarId: 'original-calendar',
      };
      await expect(
        capturedProcessor({
          id: 'confirmed-before-reconnect',
          name: data.type,
          data,
          attemptsMade: 0,
          opts: { attempts: 5 },
        }),
      ).rejects.toThrow('replacement account');
      expect(deletes).toBe(1);
      expect(GooglePushReconciliationReceiptCodec.parse(f.syncRepo.getRecentLogs(100, 1)[0]!.details!)).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'connection_changed',
        attemptPhase: 'returned_on_previous_connection',
        returnedDisposition: 'confirmed',
        payload: { googleEventId: 'original-delete-target', calendarId: 'original-calendar', connectionGeneration: 0 },
      });
    } finally {
      f.db.close();
    }
  });

  test('a skipped current attempt does not prove the whole create operation never wrote', async () => {
    let replace = () => {};
    const insert = mock(async () => ({ id: 'must-not-be-created' }));
    const f = actualPushFixture({
      findBotEventCopies: async () => {
        replace();
        return [];
      },
      insertEvent: insert,
    });
    replace = () => new UserRepository(f.db).updateGoogleToken(100, 'synthetic-replacement');
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'create',
        connectionGeneration: 0,
      };
      await expect(
        capturedProcessor({
          id: 'skipped-before-write',
          name: data.type,
          data,
          attemptsMade: 0,
          opts: { attempts: 5 },
        }),
      ).rejects.toThrow('replacement account');
      expect(insert).not.toHaveBeenCalled();
      expect(GooglePushReconciliationReceiptCodec.parse(f.syncRepo.getRecentLogs(100, 1)[0]!.details!)).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'connection_changed',
        attemptPhase: 'not_started',
        returnedDisposition: 'skipped',
        requiresReconciliation: true,
      });
      f.db.run("UPDATE sync_log SET created_at = '2000-01-01 00:00:00'");
      f.syncRepo.pruneOldLogs(90);
      expect(f.syncRepo.getRecentLogs(100, 10)).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test('a participant delete failure preserves the saved target instead of a newer mapping', async () => {
    const error = Object.assign(new Error('synthetic participant delete failure'), { code: 429 });
    const deleteEvent = mock(async () => {
      throw error;
    });
    const f = actualPushFixture({ deleteEvent });
    try {
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'current-copy',
        google_calendar_id: 'current-calendar',
        sync_status: 'synced',
      });
      await expect(
        capturedProcessor({
          id: 'old-participant-delete',
          name: 'push-participant-event',
          attemptsMade: 4,
          opts: { attempts: 5 },
          data: {
            type: 'push-participant-event',
            userId: 200,
            eventId: f.event.id,
            action: 'delete',
            connectionGeneration: 0,
            googleEventId: 'saved-copy',
            calendarId: 'saved-calendar',
          },
        }),
      ).rejects.toBe(error);
      expect(deleteEvent).toHaveBeenCalledWith('saved-calendar', 'saved-copy');
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getRecentLogs(200, 1)[0]!.details!).payload).toMatchObject({
        googleEventId: 'saved-copy',
        calendarId: 'saved-calendar',
        connectionGeneration: 0,
      });
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe('current-copy');
    } finally {
      f.db.close();
    }
  });

  test.each([
    {
      type: 'push-event',
      userId: 100,
      eventId: 1,
      action: 'delete',
      googleEventId: 'old-copy',
      calendarId: 'old-calendar',
    },
    { type: 'push-participant-event', userId: 200, eventId: 1, action: 'update' },
  ] satisfies GoogleSyncJobData[])('an unbound legacy $type $action never obtains replacement credentials', async (legacy) => {
    const writes = mock(async () => {
      throw new Error('unexpected external write');
    });
    const f = actualPushFixture({ deleteEvent: writes, insertEvent: writes, updateEvent: writes });
    try {
      const data = { ...legacy, eventId: f.event.id };
      new UserRepository(f.db).updateGoogleToken(data.userId, 'synthetic-replacement-account');
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          capturedProcessor({
            id: 'legacy-unbound',
            name: data.type,
            data,
            attemptsMade: attempt,
            opts: { attempts: 5 },
          }),
        ).rejects.toThrow('no proven original connection');
      }
      expect(f.oauthService.getAuthClient).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      const receipts = f.syncRepo.getRecentLogs(data.userId, 10);
      expect(receipts).toHaveLength(1);
      expect(GooglePushReconciliationReceiptCodec.parse(receipts[0]!.details!)).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'legacy_connection_unknown',
        attemptPhase: 'not_started',
        requiresReconciliation: true,
        payload: data,
      });
      expect(
        GooglePushReconciliationReceiptCodec.parse(receipts[0]!.details!).payload.connectionGeneration,
      ).toBeUndefined();
    } finally {
      f.db.close();
    }
  });

  test('a pure legacy owner wake-up reads current desired state without replaying a saved target', async () => {
    const inserted: string[] = [];
    const f = actualPushFixture({
      findBotEventCopies: async () => [],
      insertEvent: async (_calendarId, body) => {
        inserted.push(body.summary!);
        return { id: 'current-copy' };
      },
    });
    try {
      new UserRepository(f.db).updateGoogleToken(100, 'synthetic-current-account');
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.update(f.event.id, 100, { title: 'Current desired title' });
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      await capturedProcessor({
        id: 'legacy-wakeup',
        name: 'push-event',
        attemptsMade: 0,
        data: { type: 'push-event', userId: 100, eventId: f.event.id, action: 'update' },
      });
      expect(inserted).toEqual(['Current desired title']);
      expect(f.eventRepo.findById(f.event.id, 100)).toMatchObject({
        google_event_id: 'current-copy',
        sync_status: 'synced',
      });
    } finally {
      f.db.close();
    }
  });

  test('a manual create repair skipped after target rebinding remains unresolved', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let waitForLookup = false;
    const error = Object.assign(new Error('synthetic insert failure'), { code: 429 });
    const insertEvent = mock(async () => {
      throw error;
    });
    const f = actualPushFixture({
      findBotEventCopies: async () => {
        if (waitForLookup) {
          entered.resolve();
          await release.promise;
        }
        return [];
      },
      insertEvent,
    });
    const pendingOperations: Promise<unknown>[] = [];
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'create',
        connectionGeneration: 0,
      };
      await expect(
        capturedProcessor({ id: 'failed-create', name: data.type, data, attemptsMade: 4, opts: { attempts: 5 } }),
      ).rejects.toBe(error);
      const receipt = f.syncRepo.getRecentLogs(100, 1)[0]!;
      waitForLookup = true;
      const repair = capturedProcessor({
        id: 'repair-create',
        name: data.type,
        data: { ...data, failureLogId: receipt.id },
        attemptsMade: 0,
        opts: { attempts: 5 },
      });
      pendingOperations.push(repair);
      await awaitOperationBoundary(entered.promise, repair);
      f.eventRepo.updateSyncFields(f.event.id, { google_calendar_id: 'replacement-calendar' });
      release.resolve();
      await expect(repair).rejects.toThrow('skipped');
      expect(insertEvent).toHaveBeenCalledTimes(1);
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(receipt.id)!.details!).resolvedAt).toBeUndefined();
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      expect(f.syncRepo.getLogById(receipt.id)).not.toBeNull();
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      f.db.close();
    }
  });

  test('a late failed write retains the attempted generation without failing or notifying the replacement account', async () => {
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<never>();
    const f = actualPushFixture({
      updateEvent: async () => {
        entered.resolve();
        return response.promise;
      },
    });
    const pendingOperations: Promise<unknown>[] = [];
    try {
      const pending = capturedProcessor({
        id: 'old-write-response',
        name: 'push-event',
        attemptsMade: 4,
        opts: { attempts: 5 },
        data: { type: 'push-event', userId: 100, eventId: f.event.id, action: 'update', connectionGeneration: 0 },
      });
      pendingOperations.push(pending);
      await awaitOperationBoundary(entered.promise, pending);
      new UserRepository(f.db).updateGoogleToken(100, 'synthetic-new-connection');
      response.reject(new Error('lost old account response'));
      await expect(pending).rejects.toMatchObject({ name: 'StaleGoogleConnectionError' });
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      expect(f.notices).toHaveLength(0);
      const details = GooglePushReconciliationReceiptCodec.parse(f.syncRepo.getRecentLogs(100, 1)[0]!.details!);
      expect(details).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'connection_changed',
        attemptPhase: 'unknown',
        attemptedTarget: { connectionGeneration: 0, googleEventId: 'synthetic-copy' },
        localVersion: { connectionGeneration: 0 },
      });
    } finally {
      response.reject(new Error('Release the held response during fixture cleanup'));
      await Promise.allSettled([response.promise, ...pendingOperations]);
      f.db.close();
    }
  });
});

describe('serialized Google push provenance', () => {
  const invalidGenerations = [null, '0', false, true, 0.5, -1, Number.MAX_SAFE_INTEGER + 1];
  const targets = [
    {
      type: 'push-event',
      userId: 100,
      action: 'delete',
      googleEventId: 'original-copy',
      calendarId: 'original-calendar',
    },
    {
      type: 'push-participant-event',
      userId: 200,
      action: 'delete',
      googleEventId: 'original-copy',
      calendarId: 'original-calendar',
    },
    { type: 'push-event', userId: 100, action: 'create' },
  ] as const;

  test.each(
    targets.flatMap((target) => invalidGenerations.map((generation) => ({ target, generation }))),
  )('invalid generation $generation never becomes the current account for $target.type $target.action', async ({
    target,
    generation,
  }) => {
    const writes = mock(async () => {
      throw new Error('unexpected external mutation');
    });
    const f = actualPushFixture({ insertEvent: writes, updateEvent: writes, deleteEvent: writes });
    try {
      new UserRepository(f.db).updateGoogleToken(target.userId, 'synthetic-replacement-account');
      const data = GooglePushInvalidGenerationInputCodec.parse(
        JSON.stringify({ ...target, eventId: f.event.id, connectionGeneration: generation }),
      );
      await expect(
        capturedProcessor({
          id: 'invalid-generation',
          name: target.type,
          data,
          attemptsMade: 0,
          opts: { attempts: 5 },
        }),
      ).rejects.toThrow('Invalid Google push payload');
      expect(f.oauthService.getAuthClient).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      const receipt = GooglePushReconciliationReceiptCodec.parse(
        f.syncRepo.getRecentLogs(target.userId, 1)[0]!.details!,
      );
      expect(receipt).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'invalid_connection_generation',
        attemptPhase: 'not_started',
        requiresReconciliation: true,
        payload: { ...target, eventId: f.event.id },
      });
      expect(receipt.payload.connectionGeneration).toBeUndefined();
    } finally {
      f.db.close();
    }
  });

  test('a participant delete without its late-created ID retains uncertainty instead of confirming cleanup', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleteEvent = mock(async () => {});
    const api = makeGoogleApi({
      findBotEventCopies: async () => [],
      insertEvent: async () => {
        entered.resolve();
        await release.promise;
        return { id: 'late-participant-copy', etag: '"late"' };
      },
      deleteEvent,
    });
    const f = actualPushFixture(api);
    const pendingOperations: Promise<unknown>[] = [];
    try {
      f.participantSyncRepo.upsert(200, f.event.id, { sync_status: 'pending_push' });
      const create = f.syncService.pushParticipantEvent(api, 200, f.event.id, 'create', { connectionGeneration: 0 });
      pendingOperations.push(create);
      await awaitOperationBoundary(entered.promise, create);
      f.eventRepo.remove(f.event.id, 100);
      release.resolve();
      expect(await create).toBe('retained_for_reconciliation');
      const disposition = await f.syncService.pushParticipantEvent(api, 200, f.event.id, 'delete', {
        connectionGeneration: 0,
      });
      expect(disposition).toBe('retained_for_reconciliation');
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)).toBeNull();
      const logs = f.syncRepo.getRecentLogs(200, 10);
      expect(
        logs.some(
          (row) =>
            row.google_event_id === 'late-participant-copy' &&
            GooglePushAckReceiptCodec.parse(row.details!).requiresReconciliation,
        ),
      ).toBe(true);
      const deletion = logs.find((row) => row.action === 'delete');
      expect(GooglePushAckReceiptCodec.parse(deletion!.details!)).toMatchObject({
        kind: 'google_push_ack',
        outcome: 'external_id_unknown',
        connectionGeneration: 0,
        requiresReconciliation: true,
      });
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      f.db.close();
    }
  });
});

describe('incomplete Google deletion targets and unavailable credentials', () => {
  const copyTypes = [
    { type: 'push-event', userId: 100 },
    { type: 'push-participant-event', userId: 200 },
  ] as const;
  const incompleteTargets = [{ calendarId: 'original-calendar' }, { googleEventId: 'original-copy' }];

  test.each(
    copyTypes.flatMap((copy) =>
      incompleteTargets.flatMap((target) =>
        (['create', 'update', 'delete'] as const).map((action) => ({ copy, target, action })),
      ),
    ),
  )('$copy.type $action refuses an incomplete captured target before OAuth', async ({ copy, target, action }) => {
    const deleteEvent = mock(async () => {});
    const f = actualPushFixture({ deleteEvent });
    try {
      f.eventRepo.updateSyncFields(f.event.id, {
        google_event_id: 'current-owner-copy',
        google_calendar_id: 'current-owner-calendar',
      });
      f.participantSyncRepo.upsert(200, f.event.id, {
        google_event_id: 'current-participant-copy',
        google_calendar_id: 'current-participant-calendar',
        sync_status: 'synced',
      });
      const data = { ...copy, ...target, eventId: f.event.id, action, connectionGeneration: 0 };
      await expect(
        capturedProcessor({
          id: 'incomplete-target',
          name: copy.type,
          data,
          attemptsMade: 0,
        }),
      ).rejects.toThrow('requires both original calendar and event ID');
      expect(f.oauthService.getAuthClient).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      const receipt = GooglePushReconciliationReceiptCodec.parse(f.syncRepo.getRecentLogs(copy.userId, 1)[0]!.details!);
      expect(receipt).toMatchObject({
        reason: 'target_binding_unknown',
        attemptPhase: 'not_started',
        requiresReconciliation: true,
        payload: data,
      });
      expect(receipt.attemptedTarget).toBeUndefined();
      expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)?.google_event_id).toBe(
        'current-participant-copy',
      );
      expect(f.eventRepo.findById(f.event.id, 100)?.google_event_id).toBe('current-owner-copy');
    } finally {
      f.db.close();
    }
  });

  test.each([
    ...copyTypes,
  ])('$type retains an ID-less delete when its original OAuth connection is unavailable', async (copy) => {
    const deleteEvent = mock(async () => {});
    const f = actualPushFixture({ deleteEvent });
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.remove(f.event.id, 100);
      f.oauthService.getAuthClient.mockImplementation(async () => {
        throw Object.assign(new Error('Synthetic unavailable connection'), { name: 'GoogleNotConnectedError' });
      });
      const data = { ...copy, eventId: f.event.id, action: 'delete' as const, connectionGeneration: 0 };
      for (let attempt = 0; attempt < 2; attempt++) {
        await capturedProcessor({ id: 'unavailable-idless-delete', name: copy.type, data, attemptsMade: attempt });
      }
      expect(deleteEvent).not.toHaveBeenCalled();
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      const logs = f.syncRepo.getRecentLogs(copy.userId, 10);
      expect(logs).toHaveLength(1);
      expect(GooglePushReconciliationReceiptCodec.parse(logs[0]!.details!)).toMatchObject({
        kind: 'google_push_reconciliation',
        reason: 'connection_unavailable',
        attemptPhase: 'not_started',
        requiresReconciliation: true,
        payload: data,
      });
      expect(logs[0]!.google_event_id).toBeNull();
    } finally {
      f.db.close();
    }
  });

  test('an owner delete while its create is in flight preserves the local delete and unresolved external outcome', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleteEvent = mock(async () => {});
    const api = makeGoogleApi({
      findBotEventCopies: async () => [],
      insertEvent: async () => {
        entered.resolve();
        await release.promise;
        return { id: 'late-owner-copy', etag: '"late-owner"' };
      },
      deleteEvent,
    });
    const f = actualPushFixture(api);
    const pendingOperations: Promise<unknown>[] = [];
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const create = f.syncService.pushEvent(api, 100, f.event.id, 'create', 0);
      pendingOperations.push(create);
      await awaitOperationBoundary(entered.promise, create);
      expect(await f.syncService.pushEvent(api, 100, f.event.id, 'delete', 0)).toBe('retained_for_reconciliation');
      expect(f.eventRepo.findById(f.event.id, 100)).toBeNull();
      const deletion = f.syncRepo.getRecentLogs(100, 10).find((row) => row.action === 'delete');
      expect(GooglePushAckReceiptCodec.parse(deletion!.details!)).toMatchObject({
        kind: 'google_push_ack',
        outcome: 'external_id_unknown',
        localOutcome: 'synced',
        requiresReconciliation: true,
        connectionGeneration: 0,
        calendarId: 'primary',
      });
      release.resolve();
      expect(await create).toBe('retained_for_reconciliation');
      expect(f.eventRepo.findByIdIncludingSoftDeleted(f.event.id, 100)).toMatchObject({
        is_deleted: 1,
        google_event_id: 'late-owner-copy',
      });
      expect(deleteEvent).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      f.db.close();
    }
  });
});

describe('planned-calendar failure receipts through the real repair producer and worker', () => {
  for (const type of ['push-event', 'push-participant-event'] as const) {
    for (const action of ['create', 'update'] as const) {
      for (const route of ['retained', 'restored', 'legacy_queued'] as const) {
        test(`${type} ${action} repair preserves its receipt through ${route}`, async () => {
          const userId = type === 'push-event' ? 100 : 200;
          const plannedCalendar = type === 'push-event' ? 'planned-owner-calendar' : 'planned-participant-calendar';
          const error = Object.assign(new Error('Synthetic creation failure'), { code: 429 });
          let failing = true;
          const insertEvent = mock(async (calendarId: string) => {
            expect(calendarId).toBe(plannedCalendar);
            if (failing) throw error;
            return { id: 'confirmed-repaired-copy', etag: '"repaired"' };
          });
          const f = actualPushFixture({ findBotEventCopies: async () => [], insertEvent });
          try {
            f.eventRepo.clearGoogleSync(100);
            if (type === 'push-event') {
              f.eventRepo.updateSyncFields(f.event.id, {
                sync_status: 'pending_push',
                google_calendar_id: plannedCalendar,
              });
            } else {
              f.syncRepo.upsertSyncState(userId, 'calendar');
              f.participantSyncRepo.upsert(userId, f.event.id, {
                sync_status: 'pending_push',
                google_calendar_id: plannedCalendar,
              });
            }
            const data = { type, userId, eventId: f.event.id, action, connectionGeneration: 0 };
            await expect(
              capturedProcessor({
                id: 'planned-create-failure',
                name: type,
                data,
                opts: { attempts: 5 },
                attemptsMade: 4,
              }),
            ).rejects.toBe(error);
            const row = f.syncRepo.getRecentLogs(userId, 10)[0]!;
            const originalReceipt = PushFailureReceiptCodec.parse(row.details!);
            expect(originalReceipt.payload).toMatchObject({ calendarId: plannedCalendar, connectionGeneration: 0 });
            expect(originalReceipt.payload.googleEventId).toBeUndefined();
            let repairData: GoogleSyncJobData;
            let repairId: string;
            if (route === 'legacy_queued') {
              repairData = { ...originalReceipt.payload, failureLogId: row.id };
              repairId = 'previously-queued-repair';
            } else if (route === 'retained') {
              const job = makeGoogleJob(data, { attempts: 5 }, 'planned-create-failure');
              job.attemptsMade = 5;
              job.attemptsStarted = 5;
              const reprocessJob = mock(async () => {});
              Object.defineProperty(job, 'scripts', { value: { reprocessJob } });
              job.getState = async () => 'failed';
              job.updateData = async (next) => {
                job.data = next;
              };
              const add = mock(async () => job);
              await retryFailedGooglePush(
                makeGoogleQueue({ getJob: async () => job, add }),
                f.syncRepo,
                failureManager(f),
                row.id,
                true,
              );
              expect(reprocessJob).toHaveBeenCalledWith(job, 'failed', {
                resetAttemptsMade: true,
                resetAttemptsStarted: true,
              });
              expect(job.attemptsMade).toBe(0);
              expect(add).not.toHaveBeenCalled();
              repairData = job.data;
              repairId = job.id!;
            } else {
              const add = makeQueueAdd();
              await retryFailedGooglePush(
                makeGoogleQueue({ getJob: async () => undefined, add }),
                f.syncRepo,
                failureManager(f),
                row.id,
                true,
              );
              expect(add).toHaveBeenCalledTimes(1);
              const [, queued, options] = add.mock.calls[0]!;
              expect(options).toMatchObject({ attempts: 5 });
              repairData = queued;
              repairId = options!.jobId!;
            }
            if (route !== 'legacy_queued') {
              expect(repairData.calendarId).toBeUndefined();
              expect(repairData.googleEventId).toBeUndefined();
            }
            expect(repairData).toMatchObject({ failureLogId: row.id, connectionGeneration: 0 });
            failing = false;
            await capturedProcessor({
              id: repairId,
              name: type,
              data: repairData,
              opts: { attempts: 5 },
              attemptsMade: 0,
            });
            expect(insertEvent).toHaveBeenCalledTimes(2);
            const current =
              type === 'push-event'
                ? f.eventRepo.findById(f.event.id, userId)
                : f.participantSyncRepo.getByUserAndEvent(userId, f.event.id);
            expect(current).toMatchObject({
              sync_status: 'synced',
              google_event_id: 'confirmed-repaired-copy',
              google_calendar_id: plannedCalendar,
            });
            const resolved = PushFailureReceiptCodec.parse(f.syncRepo.getLogById(row.id)!.details!);
            expect(resolved.resolvedAt).toBeString();
            expect(resolved.payload).toEqual(originalReceipt.payload);
            expect(resolved.fingerprint).toBe(originalReceipt.fingerprint);
            expect(f.notices).toHaveLength(1);
          } finally {
            f.db.close();
          }
        });
      }
    }
  }

  test.each([
    'original_calendar',
    'normalized_current',
  ] as const)('a stale planned-calendar repair is rejected before OAuth (%s)', async (wireForm) => {
    const error = Object.assign(new Error('Synthetic failed create'), { code: 429 });
    const insertEvent = mock(async () => {
      throw error;
    });
    const f = actualPushFixture({ findBotEventCopies: async () => [], insertEvent });
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push', google_calendar_id: 'planned-calendar' });
      const originalData = {
        type: 'push-event' as const,
        userId: 100,
        eventId: f.event.id,
        action: 'create' as const,
        connectionGeneration: 0,
      };
      await expect(
        capturedProcessor({
          id: 'stale-planned-create',
          name: originalData.type,
          data: originalData,
          opts: { attempts: 5 },
          attemptsMade: 4,
        }),
      ).rejects.toBe(error);
      const row = f.syncRepo.getRecentLogs(100, 10)[0]!;
      const receipt = PushFailureReceiptCodec.parse(row.details!);
      const data: GoogleSyncJobData = { ...receipt.payload, failureLogId: row.id };
      if (wireForm === 'normalized_current') delete data.calendarId;
      f.eventRepo.update(f.event.id, 100, { title: 'A new desired version' });
      f.oauthService.getAuthClient.mockClear();
      await expect(
        capturedProcessor({
          id: 'stale-planned-repair',
          name: data.type,
          data,
          opts: { attempts: 5 },
          attemptsMade: 0,
        }),
      ).rejects.toThrow('does not match the current target');
      expect(f.oauthService.getAuthClient).not.toHaveBeenCalled();
      expect(insertEvent).toHaveBeenCalledTimes(1);
      expect(PushFailureReceiptCodec.parse(f.syncRepo.getLogById(row.id)!.details!)).toEqual(receipt);
    } finally {
      f.db.close();
    }
  });
});

describe('delete capture learns only a proven same-binding create acknowledgement', () => {
  for (const scenario of ['existing_participant_binding', 'new_participant_binding', 'owner_binding'] as const) {
    test(`AI delete preserves a create that returns during queue.add (${scenario})`, async () => {
      const { db, ctx } = createEventToolFixture();
      const events = new EventRepository(db);
      const sync = new GoogleSyncRepository(db);
      const calendars = new GoogleCalendarRepository(db);
      const participants = new ParticipantRepository(db);
      const copies = new ParticipantGoogleSyncRepository(db);
      const participantId = 200;
      ctx.userRepo.create({ telegram_id: participantId, timezone: 'UTC' });
      const event = ctx.eventService.createEvent({
        user_id: USER_ID,
        title: 'Create acknowledged before the local delete',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        timezone: 'UTC',
      });
      const ownerCreate = scenario === 'owner_binding';
      const creatingUser = ownerCreate ? USER_ID : participantId;
      events.updateSyncFields(event.id, {
        google_calendar_id: 'original-owner-calendar',
        sync_status: 'pending_push',
        ...(ownerCreate ? {} : { google_event_id: 'original-owner-copy' }),
      });
      participants.add(event.id, participantId, 'accepted');
      if (scenario !== 'new_participant_binding') {
        copies.upsert(participantId, event.id, {
          google_calendar_id: 'original-participant-calendar',
          sync_status: 'pending_push',
          ...(ownerCreate ? { google_event_id: 'original-participant-copy' } : {}),
        });
      }
      const originalMapping = copies.getByUserAndEvent(participantId, event.id);
      for (const userId of [USER_ID, participantId]) sync.upsertSyncState(userId, 'synthetic-scope');
      const createEntered = Promise.withResolvers<void>();
      const createRelease = Promise.withResolvers<void>();
      const enqueueEntered = Promise.withResolvers<void>();
      const enqueueRelease = Promise.withResolvers<void>();
      const queued: GoogleSyncJobData[] = [];
      const deleteEvent = mock(async (_calendar: string, _id: string) => {});
      let held = false;
      mockQueueAdd.mockImplementation(async (_name, data) => {
        queued.push(data);
        if (!held && data.type === 'push-participant-event') {
          held = true;
          enqueueEntered.resolve();
          await enqueueRelease.promise;
        }
        return { id: 'synthetic-job' };
      });
      const pendingOperations: Promise<unknown>[] = [];
      try {
        const { queue, changeNotifier } = createGoogleSyncQueue({
          db,
          eventRepo: events,
          syncRepo: sync,
          calendarRepo: calendars,
          participantSyncRepo: copies,
          config: makeConfig({}),
          redisUrl: 'redis://localhost:6379',
          oauthService: makeOAuthService({ getAuthClient: async () => new OAuth2Client() }),
          createCalendarApi: () =>
            makeGoogleApi({
              findBotEventCopies: async () => [],
              insertEvent: async () => {
                createEntered.resolve();
                await createRelease.promise;
                return { id: 'confirmed-during-enqueue', etag: '"confirmed"' };
              },
              deleteEvent,
            }),
          sendMessage: async () => {},
          changeNotifierDeps: {
            participantRepo: participants,
            participantSyncRepo: copies,
            editProposalRepo: new EditProposalRepository(db),
            invitationRepo: new InvitationRepository(db),
            materializer: new ReminderMaterializer(
              new EventReminderRepository(db),
              new NotificationPreferencesRepository(db),
            ),
            notifyUser: async () => {},
            editMessage: async () => {},
            getUserLang: () => 'en',
            getUserName: () => 'Synthetic user',
          },
        });
        const createType = ownerCreate ? 'push-event' : 'push-participant-event';
        const create = capturedProcessor({
          id: 'create-before-deletion',
          name: createType,
          data: {
            type: createType,
            userId: creatingUser,
            eventId: event.id,
            action: 'create',
            connectionGeneration: 0,
          },
          attemptsMade: 0,
          opts: { attempts: 5 },
        });
        pendingOperations.push(create);
        await awaitOperationBoundary(createEntered.promise, create);
        const deleting = handleDeleteEvent(
          {
            ...ctx,
            toolOrigin: 'intent_workflow',
            participantRepo: participants,
            eventService: new EventService({ eventRepo: events, changeNotifier }),
            google: {
              googleCalendarRepo: calendars,
              getConnectionGeneration: (userId) => sync.getConnectionGeneration(userId),
              schedulePush: createPushScheduler(sync, events, queue),
              scheduleParticipantPush: createParticipantPushScheduler(sync, copies, queue),
            },
          },
          { event_id: event.id },
        );
        pendingOperations.push(deleting);
        await awaitOperationBoundary(enqueueEntered.promise, deleting);
        createRelease.resolve();
        await create;
        const linked = ownerCreate
          ? events.findById(event.id, USER_ID)
          : copies.getByUserAndEvent(participantId, event.id);
        expect(linked?.google_event_id).toBe('confirmed-during-enqueue');
        if (scenario === 'existing_participant_binding') {
          expect(copies.getByUserAndEvent(participantId, event.id)?.id).toBe(originalMapping?.id);
        }
        // The serial worker may take the accepted job before the producer's enqueue await returns.
        // Its original ID-less payload cannot acquire the mapping established by the prior create.
        if (!ownerCreate) {
          const data = queued[0]!;
          expect(data.type).toBe('push-participant-event');
          expect(data.googleEventId).toBeUndefined();
          expect(data.calendarId).toBeUndefined();
          await capturedProcessor({
            id: 'pre-cascade-idless-delete',
            name: data.type,
            data,
            attemptsMade: 0,
            opts: { attempts: 5 },
          });
          expect(deleteEvent).not.toHaveBeenCalled();
          expect(copies.getByUserAndEvent(participantId, event.id)?.google_event_id).toBe('confirmed-during-enqueue');
          const retained = sync.getRecentLogs(participantId, 10).find((row) => row.action === 'delete');
          expect(retained?.google_event_id).toBe('confirmed-during-enqueue');
          expect(GooglePushAckReceiptCodec.parse(retained!.details!)).toMatchObject({
            outcome: 'delete_not_attempted',
            requiresReconciliation: true,
            connectionGeneration: 0,
            calendarId: null,
            observedMappingId: copies.getByUserAndEvent(participantId, event.id)!.id,
            targetProvenance: 'observed_mapping_without_original_binding',
          });
        }
        enqueueRelease.resolve();
        expect((await deleting).success).toBe(true);
        await flushPromises();
        expect(events.findById(event.id, USER_ID)).toBeNull();
        expect(copies.getByUserAndEvent(participantId, event.id)).toBeNull();

        expectLearnedDeletionTarget(scenario, queued, sync, participantId, creatingUser, ownerCreate);

        // Continue the serial drain; participant job zero already ran before the local cascade.
        const pendingJobs = ownerCreate ? queued : queued.slice(1);
        for (const [index, data] of pendingJobs.entries()) {
          await capturedProcessor({
            id: `delete-after-ack-${index}`,
            name: data.type,
            data,
            attemptsMade: 0,
            opts: { attempts: 5 },
          });
        }
        const newCopyDeletes = deleteEvent.mock.calls.filter(([, id]) => id === 'confirmed-during-enqueue');
        expect(newCopyDeletes).toHaveLength(scenario === 'new_participant_binding' ? 0 : 1);
        if (scenario === 'new_participant_binding') {
          db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
          sync.pruneOldLogs(30);
          expect(
            sync
              .getRecentLogs(participantId, 10)
              .some(
                (row) =>
                  row.google_event_id === 'confirmed-during-enqueue' &&
                  row.details?.includes('deletion_binding_changed'),
              ),
          ).toBe(true);
        }
      } finally {
        createRelease.resolve();
        enqueueRelease.resolve();
        await Promise.allSettled(pendingOperations);
        await flushPromises();
        mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
        db.close();
      }
    });
  }
});

test('a confirmed participant delete stays confirmed when only the local cascade removed its mapping', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const api = makeGoogleApi({
    deleteEvent: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  const f = actualPushFixture(api);
  const pendingOperations: Promise<unknown>[] = [];
  try {
    f.participantSyncRepo.upsert(200, f.event.id, {
      google_event_id: 'captured-participant-copy',
      google_calendar_id: 'captured-calendar',
      sync_status: 'synced',
    });
    const deleting = f.syncService.pushParticipantEvent(api, 200, f.event.id, 'delete', {
      connectionGeneration: 0,
      googleEventId: 'captured-participant-copy',
      calendarId: 'captured-calendar',
    });
    pendingOperations.push(deleting);
    await awaitOperationBoundary(entered.promise, deleting);
    f.eventRepo.remove(f.event.id, 100);
    release.resolve();
    expect(await deleting).toBe('confirmed');
    expect(f.participantSyncRepo.getByUserAndEvent(200, f.event.id)).toBeNull();
    expect(f.syncRepo.getRecentLogs(200, 10)).toMatchObject([
      {
        action: 'delete',
        google_event_id: 'captured-participant-copy',
        details: 'participant_sync',
      },
    ]);
  } finally {
    release.resolve();
    await Promise.allSettled(pendingOperations);
    f.db.close();
  }
});

describe('public owner deletion reaches the serial worker after local cleanup', () => {
  test.each([
    'soft_deleted',
    'missing',
    'late_id',
  ])('%s retains an unattempted owner delete with available OAuth', async (state) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleteEvent = mock(async () => {});
    const f = actualPushFixture({
      findBotEventCopies: async () => [],
      insertEvent: async () => {
        entered.resolve();
        await release.promise;
        return { id: 'late-owner-id-before-delete-worker', etag: '"late-owner"' };
      },
      deleteEvent,
    });
    const queued: GoogleSyncJobData[] = [];
    mockQueueAdd.mockImplementation(async (_name, data) => {
      queued.push(data);
      return { id: 'synthetic-job' };
    });
    let creating: Promise<void> | undefined;
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const notifier = new EventChangeNotifier({
        eventRepo: f.eventRepo,
        syncRepo: f.syncRepo,
        googlePushRepo: new GooglePushRepository(f.db),
        participantRepo: new ParticipantRepository(f.db),
        participantSyncRepo: f.participantSyncRepo,
        editProposalRepo: new EditProposalRepository(f.db),
        invitationRepo: new InvitationRepository(f.db),
        materializer: new ReminderMaterializer(
          new EventReminderRepository(f.db),
          new NotificationPreferencesRepository(f.db),
        ),
        syncQueue: f.queue,
        notifyUser: async () => {},
        editMessage: async () => {},
        getUserLang: () => 'en',
      });
      const service = new EventService({ eventRepo: f.eventRepo, changeNotifier: notifier });
      creating =
        state === 'late_id'
          ? capturedProcessor({
              id: 'owner-create-before-public-delete',
              name: 'push-event',
              data: { type: 'push-event', userId: 100, eventId: f.event.id, action: 'create', connectionGeneration: 0 },
              attemptsMade: 0,
              opts: { attempts: 5 },
            })
          : undefined;
      if (creating)
        await Promise.race([
          entered.promise,
          creating.then(() => {
            throw new Error('Create finished before entering the held Google request');
          }),
        ]);
      expect(service.deleteEvent(f.event.id, 100)).toBe(true);
      await flushPromises();
      expect(queued).toHaveLength(1);
      const data = queued[0]!;
      expect(data).toMatchObject({ type: 'push-event', action: 'delete', connectionGeneration: 0 });
      expect(data.googleEventId).toBeUndefined();
      if (creating) {
        release.resolve();
        await creating;
        expect(f.eventRepo.findByIdIncludingSoftDeleted(f.event.id, 100)?.google_event_id).toBe(
          'late-owner-id-before-delete-worker',
        );
      }
      if (state === 'missing') f.db.run('DELETE FROM events WHERE id = ?', [f.event.id]);
      // Concurrency:1 means the create response, if any, arrives before this queued delete runs.
      await capturedProcessor({ id: 'owner-delete-after-local-cleanup', name: data.type, data, attemptsMade: 0 });
      expect(f.oauthService.getAuthClient).toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(f.eventRepo.findById(f.event.id, 100)).toBeNull();
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      const deletion = f.syncRepo.getRecentLogs(100, 10).find((row) => row.action === 'delete');
      expect(deletion).toBeDefined();
      expect(deletion!.google_event_id).toBe(state === 'late_id' ? 'late-owner-id-before-delete-worker' : null);
      expect(GooglePushAckReceiptCodec.parse(deletion!.details!)).toMatchObject({
        kind: 'google_push_ack',
        targetKind: 'owner',
        requiresReconciliation: true,
        connectionGeneration: 0,
        observedConnectionGeneration: 0,
        localState: state === 'missing' ? 'missing' : 'soft_deleted',
        outcome: state === 'late_id' ? 'delete_not_attempted' : 'external_id_unknown',
      });
      if (state === 'late_id') {
        expect(GooglePushAckReceiptCodec.parse(deletion!.details!)).toMatchObject({
          calendarId: 'primary',
          targetProvenance: 'observed_binding_on_original_connection',
        });
      }
    } finally {
      release.resolve();
      await creating?.catch(() => {});
      mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
      f.db.close();
    }
  });
});

describe('Google reconciliation receipts retain distinct observations', () => {
  test('reused queue ids and stronger attempt evidence survive deduplication and pruning', () => {
    const f = actualPushFixture({});
    const failures = new GooglePushFailures({
      db: f.db,
      eventRepo: f.eventRepo,
      syncRepo: f.syncRepo,
      participantSyncRepo: f.participantSyncRepo,
      sendMessage: async () => {},
    });
    try {
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'delete',
        connectionGeneration: 0,
        calendarId: 'original-calendar',
        googleEventId: 'original-copy',
      };
      const retain = (payload: GoogleSyncJobData) =>
        failures.retainForReconciliation(payload, 'reused-redis-id', 'connection_changed', 'not_started');
      retain(data);
      retain(data);
      expect(f.syncRepo.getRecentLogs(100, 20)).toHaveLength(1);

      const another = f.eventRepo.create({
        user_id: 100,
        title: 'Another actual event',
        start_at: '2027-01-02T10:00:00Z',
        timezone: 'UTC',
      });
      retain({ ...data, eventId: another.id, googleEventId: 'another-copy' });
      retain({ ...data, connectionGeneration: 1 });
      const attempt = failures.capture(data);
      expect(attempt).not.toBeNull();
      failures.retainForReconciliation(data, 'reused-redis-id', 'connection_changed', 'unknown', attempt);
      failures.retainForReconciliation(data, 'reused-redis-id', 'connection_changed', 'unknown', attempt);
      expect(f.syncRepo.getRecentLogs(100, 20)).toHaveLength(4);

      f.eventRepo.update(f.event.id, 100, { title: 'A later observed revision' });
      const newerAttempt = failures.capture(data);
      expect(newerAttempt?.localVersion).not.toEqual(attempt?.localVersion);
      failures.retainForReconciliation(data, 'reused-redis-id', 'connection_changed', 'unknown', newerAttempt);
      failures.retainForReconciliation(
        data,
        'reused-redis-id',
        'connection_changed',
        'returned_on_previous_connection',
        newerAttempt,
        'confirmed',
      );
      const receipts = f.syncRepo.getRecentLogs(100, 20);
      expect(receipts).toHaveLength(6);
      expect(receipts.filter((row) => row.event_id === another.id)).toHaveLength(1);
      expect(receipts.map((row) => GooglePushReconciliationReceiptCodec.parse(row.details!).attemptPhase)).toEqual(
        expect.arrayContaining(['not_started', 'unknown', 'returned_on_previous_connection']),
      );
      expect(
        receipts.filter((row) => GooglePushReconciliationReceiptCodec.parse(row.details!).attemptedTarget),
      ).toHaveLength(3);
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      expect(f.syncRepo.getRecentLogs(100, 20)).toHaveLength(6);
    } finally {
      f.db.close();
    }
  });
});

describe('unresolved effects survive retries and local supersession', () => {
  test.each([
    'connection_changed',
    'connection_unavailable',
  ] as const)('%s retains a prior successful create whose response was lost', async (reason) => {
    const responseLost = new Error('Synthetic response loss after Google accepted creation');
    const remoteCopies = new Set<string>();
    const insertEvent = mock(async () => {
      remoteCopies.add('accepted-before-response-loss');
      throw responseLost;
    });
    const f = actualPushFixture({ findBotEventCopies: async () => [], insertEvent });
    try {
      f.eventRepo.clearGoogleSync(100);
      f.eventRepo.updateSyncFields(f.event.id, { sync_status: 'pending_push' });
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'create',
        connectionGeneration: 0,
      };
      const job = { id: 'unknown-before-retry', name: data.type, data, attemptsMade: 0, opts: { attempts: 5 } };
      await expect(capturedProcessor(job)).rejects.toBe(responseLost);
      expect(remoteCopies.size).toBe(1);
      expect(f.eventRepo.findById(f.event.id, 100)?.google_event_id).toBeNull();
      expect(f.syncRepo.getRecentLogs(100, 10)).toEqual([]);

      if (reason === 'connection_changed') {
        new UserRepository(f.db).updateGoogleToken(100, 'synthetic-replacement');
        await expect(capturedProcessor({ ...job, attemptsMade: 1 })).rejects.toThrow('replacement account');
        expect(f.oauthService.getAuthClient).toHaveBeenCalledTimes(1);
      } else {
        f.oauthService.getAuthClient.mockImplementation(async () => {
          throw Object.assign(new Error('Synthetic unavailable connection'), { name: 'GoogleNotConnectedError' });
        });
        await capturedProcessor({ ...job, attemptsMade: 1 });
        expect(f.oauthService.getAuthClient).toHaveBeenCalledTimes(2);
      }
      expect(insertEvent).toHaveBeenCalledTimes(1);
      expect(f.notices).toEqual([]);
      expectUncertainPushRetained(f.db, f.syncRepo, data, reason);
    } finally {
      f.db.close();
    }
  });

  test('a failed captured DELETE remains retained after a local title ABA change', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const error = Object.assign(new Error('Synthetic access-unknown delete'), { code: 404 });
    const f = actualPushFixture({
      deleteEvent: async () => {
        entered.resolve();
        await release.promise;
        throw error;
      },
    });
    const pendingOperations: Promise<unknown>[] = [];
    try {
      const data: GoogleSyncJobData = {
        type: 'push-event',
        userId: 100,
        eventId: f.event.id,
        action: 'delete',
        googleEventId: 'synthetic-copy',
        calendarId: 'primary',
        connectionGeneration: 0,
      };
      const deleting = capturedProcessor({
        id: 'delete-with-local-aba',
        name: data.type,
        data,
        attemptsMade: 4,
        opts: { attempts: 5 },
      });
      pendingOperations.push(deleting);
      await awaitOperationBoundary(entered.promise, deleting);
      f.eventRepo.update(f.event.id, 100, { title: 'Temporary local title' });
      f.eventRepo.update(f.event.id, 100, { title: f.event.title });
      release.resolve();
      await expect(deleting).rejects.toBe(error);
      expect(f.eventRepo.findById(f.event.id, 100)?.sync_status).toBe('pending_push');
      expect(f.notices).toEqual([]);
      expectSupersededDeleteRetained(f.db, f.syncRepo, data);
    } finally {
      release.resolve();
      await Promise.allSettled(pendingOperations);
      f.db.close();
    }
  });
});
