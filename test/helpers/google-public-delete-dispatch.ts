import { expect, mock, test } from 'bun:test';
import { OAuth2Client } from 'google-auth-library';
import type { EnvConfig } from '../../src/config/env.ts';
import { EditProposalRepository } from '../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../src/database/repositories/google-calendar.repository.ts';
import { GooglePushRepository } from '../../src/database/repositories/google-push.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { InvitationRepository } from '../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../src/database/repositories/participant-google-sync.repository.ts';
import { handleDeleteEvent } from '../../src/services/ai/tool-handlers/events.ts';
import { EventChangeNotifier } from '../../src/services/event/event-change-notifier.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import type { GoogleOAuthService } from '../../src/services/google/oauth.ts';
import { GooglePushFailures } from '../../src/services/google/push-failure.ts';
import { createParticipantPushScheduler, createPushScheduler } from '../../src/services/google/push-scheduler.ts';
import { retryFailedGooglePush } from '../../src/services/google/retry-failed-push.ts';
import type { createGoogleSyncQueue, GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';
import { ReminderMaterializer } from '../../src/services/notification/materializer.ts';
import { createEventToolFixture, USER_ID } from '../services/ai/tool-handlers/events-fixtures.ts';
import { GooglePushReconciliationReceiptCodec } from './google-push-receipts.ts';
import { makeGoogleApi, makeGoogleQueue, makeQueueAdd } from './google-sync-mocks.ts';
import { flushPromises } from './mock-context.ts';

interface PublicDeleteHarness {
  createQueue: typeof createGoogleSyncQueue;
  config: EnvConfig;
  makeOAuthService: (partial: Partial<GoogleOAuthService>) => GoogleOAuthService;
  processJob: (job: { id: string; name: string; data: GoogleSyncJobData; attemptsMade: number }) => Promise<void>;
}

interface PublicDeleteScenario {
  label: string;
  via: 'ai' | 'service';
  notifier: boolean;
  ownerPush: boolean;
  participantPush: boolean;
  source: 'known' | 'unknown' | 'fresh';
}

function publicDeleteFixture(scenario: PublicDeleteScenario, harness: PublicDeleteHarness) {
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
    harness.createQueue({
      db,
      eventRepo,
      syncRepo,
      participantSyncRepo,
      calendarRepo,
      config: harness.config,
      redisUrl: 'redis://localhost:6379',
      oauthService: harness.makeOAuthService(oauthService),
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
      syncRepo,
      googlePushRepo: new GooglePushRepository(db),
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
        getConnectionGeneration: (userId: number) => syncRepo.getConnectionGeneration(userId),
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
  harness: PublicDeleteHarness,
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
      await expect(harness.processJob(job)).rejects.toThrow('requires both original calendar and event ID');
      expect(f.oauthService.getAuthClient).toHaveBeenCalledTimes(authCalls);
      const row = f.syncRepo.getRecentLogs(USER_ID, 1)[0]!;
      expect(GooglePushReconciliationReceiptCodec.parse(row.details!)).toMatchObject({
        reason: 'target_binding_unknown',
        attemptPhase: 'not_started',
        payload: { googleEventId: 'original-owner-copy', connectionGeneration: 0 },
        requiresReconciliation: true,
      });
      f.db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
      f.syncRepo.pruneOldLogs(30);
      expect(f.syncRepo.getLogById(row.id)?.details).toBe(row.details);
    } else {
      await harness.processJob(job);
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

export function registerPublicDeleteDispatchTests(harness: PublicDeleteHarness): void {
  registerUnavailableDeleteTests(harness);
  test.each(publicDeleteScenarios)('$label has one dispatch owner per Google copy', async (scenario) => {
    const f = publicDeleteFixture(scenario, harness);
    try {
      if (scenario.source === 'fresh') {
        const data: GoogleSyncJobData = {
          type: 'push-event',
          userId: USER_ID,
          eventId: f.event.id,
          action: 'create',
          connectionGeneration: 0,
        };
        await harness.processJob({ id: 'fresh-create', name: data.type, data, attemptsMade: 0 });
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
      await drainPublicDeletion(f, scenario, harness);
    } finally {
      await flushPromises();
      f.db.close();
    }
  });
}

function registerUnavailableDeleteTests(harness: PublicDeleteHarness): void {
  test.each([
    ['owner', 'revoked', true],
    ['participant', 'revoked', true],
    ['owner', 'missing', true],
    ['participant', 'missing', true],
    ['owner', 'revoked', false],
    ['participant', 'revoked', false],
  ] as const)('public delete retains %s/%s with notifier=%s', async (target, availability, notifier) => {
    const f = publicDeleteFixture(
      {
        label: 'Unavailable original connection',
        via: 'ai',
        notifier,
        ownerPush: true,
        participantPush: true,
        source: 'known',
      },
      harness,
    );
    try {
      const userId = target === 'owner' ? USER_ID : 200;
      if (availability === 'revoked') f.syncRepo.markRevoked(userId);
      else f.syncRepo.deleteSyncState(userId);
      const generation = f.syncRepo.getConnectionGeneration(userId);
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
        connectionGeneration: generation,
        googleEventId: `original-${target}-copy`,
        calendarId: `original-${target}-calendar`,
      });
      await harness.processJob({ id: 'unavailable-delete', name: data.type, data, attemptsMade: 0 });
      expect(f.deleteEvent).not.toHaveBeenCalled();
      expect(f.syncNotice).not.toHaveBeenCalled();
      const row = f.syncRepo.getRecentLogs(userId, 1)[0]!;
      expect(GooglePushReconciliationReceiptCodec.parse(row.details!)).toMatchObject({
        reason: 'connection_unavailable',
        attemptPhase: 'not_started',
        requiresReconciliation: true,
        payload: data,
      });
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
      await harness.processJob({ id: 'available-other-delete', name: other.type, data: other, attemptsMade: 0 });
      expect(f.deleteEvent).toHaveBeenCalledTimes(1);
      expect(f.deleteEvent).toHaveBeenCalledWith(other.calendarId, other.googleEventId);
    } finally {
      await flushPromises();
      f.db.close();
    }
  });
}
