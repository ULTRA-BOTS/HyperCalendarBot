// Production producers and real SQLite around delayed notifications/reconnects. All transport is synthetic.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type AddEventRuntime, runAddEventStep } from '../../../src/bot/scenes/add-event-steps.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GooglePushRepository } from '../../../src/database/repositories/google-push.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { GroupMemberRepository } from '../../../src/database/repositories/group-member.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { EventChangeNotifier } from '../../../src/services/event/event-change-notifier.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { processExpiredEditProposals } from '../../../src/services/google/edit-proposal-expiry.ts';
import { mayPullLinkedCopy } from '../../../src/services/google/google-copy-policy.ts';
import { createParticipantPushScheduler, createPushScheduler } from '../../../src/services/google/push-scheduler.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { SyncService } from '../../../src/services/google/sync-service.ts';
import { ReminderMaterializer } from '../../../src/services/notification/materializer.ts';
import { GooglePushAckReceiptCodec } from '../../helpers/google-push-receipts.ts';
import { makeGoogleApi, makeGoogleJob, makeGoogleQueue } from '../../helpers/google-sync-mocks.ts';
import { awaitOperationBoundary } from '../../helpers/held-operation.ts';

const OWNER = 100;
const GUEST = 200;

describe('Google producer and participant connection ownership', () => {
  let db: Database;
  let events: EventRepository;
  let users: UserRepository;
  let sync: GoogleSyncRepository;
  let copies: ParticipantGoogleSyncRepository;
  let participants: ParticipantRepository;
  let proposals: EditProposalRepository;
  let eventId: number;
  let jobs: GoogleSyncJobData[];

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    users = new UserRepository(db);
    for (const userId of [OWNER, GUEST]) {
      users.create({ telegram_id: userId });
      users.updateGoogleToken(userId, 'synthetic-original-connection');
    }
    events = new EventRepository(db);
    sync = new GoogleSyncRepository(db);
    for (const userId of [OWNER, GUEST]) sync.upsertSyncState(userId, 'synthetic-scope');
    copies = new ParticipantGoogleSyncRepository(db);
    participants = new ParticipantRepository(db);
    proposals = new EditProposalRepository(db);
    eventId = events.create({
      user_id: OWNER,
      title: 'Synthetic event',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'UTC',
    }).id;
    events.updateSyncFields(eventId, {
      google_event_id: 'owner-old-copy',
      google_calendar_id: 'owner-old-calendar',
      sync_status: 'pending_push',
    });
    participants.add(eventId, GUEST, 'accepted');
    copies.upsert(GUEST, eventId, {
      google_event_id: 'guest-old-copy',
      google_calendar_id: 'guest-old-calendar',
      sync_status: 'synced',
    });
    jobs = [];
  });
  afterEach(() => db.close());

  function queue(onAdd?: () => void) {
    return makeGoogleQueue({
      add: async (_name, data) => {
        onAdd?.();
        jobs.push(data);
        return makeGoogleJob(data);
      },
    });
  }
  function notifier(notifyUser: (userId: number, text: string) => Promise<void> = async () => {}) {
    return new EventChangeNotifier({
      googlePushRepo: new GooglePushRepository(db),
      eventRepo: events,
      syncRepo: sync,
      participantRepo: participants,
      participantSyncRepo: copies,
      editProposalRepo: proposals,
      invitationRepo: new InvitationRepository(db),
      syncQueue: queue(),
      materializer: new ReminderMaterializer(
        new EventReminderRepository(db),
        new NotificationPreferencesRepository(db),
      ),
      notifyUser,
      editMessage: async () => {},
      getUserLang: () => 'en',
    });
  }
  function service() {
    return new SyncService(db, events, sync, new GoogleCalendarRepository(db), undefined, undefined, copies);
  }
  function replaceGuest() {
    users.updateGoogleToken(GUEST, 'synthetic-replacement-connection');
    copies.deleteByUser(GUEST);
    copies.upsert(GUEST, eventId, {
      google_event_id: 'guest-new-copy',
      google_calendar_id: 'guest-new-calendar',
      sync_status: 'synced',
      google_etag: '"new"',
    });
  }

  test('change notifier captures both generations before notifications can reconnect an account', async () => {
    await notifier(async () => {
      users.updateGoogleToken(OWNER, 'synthetic-new-owner');
      replaceGuest();
    }).onEventChanged({
      event: events.findById(eventId, OWNER)!,
      changes: [{ field: 'title', oldValue: 'Old', newValue: 'New' }],
      source: 'bot',
    });
    expect(jobs).toHaveLength(2);
    expect(jobs.every((job) => job.connectionGeneration === 1)).toBe(true);
    expect(sync.getConnectionGeneration(GUEST)).toBe(2);
    expect(copies.getByUserAndEvent(GUEST, eventId)).toMatchObject({
      google_event_id: 'guest-new-copy',
      sync_status: 'synced',
    });
  });

  test('delayed delete notifier retains original external targets and cannot clean a replacement mapping', async () => {
    const committed = Promise.withResolvers<void>();
    const pending = notifier().onEventDeleted({
      event: events.findById(eventId, OWNER)!,
      source: 'bot',
      committed: committed.promise,
    });
    try {
      events.remove(eventId, OWNER);
      users.updateGoogleToken(OWNER, 'synthetic-new-owner');
      replaceGuest();
      committed.resolve();
      await pending;
      expect(jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'push-event',
            googleEventId: 'owner-old-copy',
            calendarId: 'owner-old-calendar',
            connectionGeneration: 1,
          }),
          expect.objectContaining({
            type: 'push-participant-event',
            googleEventId: 'guest-old-copy',
            calendarId: 'guest-old-calendar',
            connectionGeneration: 1,
          }),
        ]),
      );
      expect(copies.getByUserAndEvent(GUEST, eventId)?.google_event_id).toBe('guest-new-copy');
    } finally {
      committed.resolve();
      await Promise.allSettled([pending]);
    }
  });

  test('proposal expiry emits a generation-bound revert before its first await', async () => {
    const proposal = proposals.create({
      event_id: eventId,
      proposer_id: GUEST,
      changes: '[]',
      source: 'google_sync',
      expires_at: '2000-01-01 00:00:00',
    });
    await processExpiredEditProposals({
      eventRepo: events,
      editProposalRepo: proposals,
      syncRepo: sync,
      syncQueue: queue(replaceGuest),
      notifyUser: async () => {},
      editMessage: async () => {},
      getUserLang: () => 'en',
    });
    expect(proposals.findById(proposal.id)?.status).toBe('expired');
    expect(jobs).toMatchObject([{ type: 'push-participant-event', action: 'update', connectionGeneration: 1 }]);
    expect(sync.getConnectionGeneration(GUEST)).toBe(2);
  });

  test('add-event scene schedules its committed event before scene persistence can reconnect', async () => {
    const schedule = createPushScheduler(sync, events, queue());
    const state = {
      title: 'Scene event',
      startAt: new Date(Date.now() + 86_400_000).toISOString(),
      promptMessageId: 11,
    };
    const runtime: AddEventRuntime = {
      step: 7,
      firstTime: false,
      lang: 'en',
      user: users.findByTelegramId(OWNER)!,
      state,
      params: undefined,
      timezone: 'UTC',
      chatId: OWNER,
      message: undefined,
      callback: { data: 'add:confirm', messageId: 11, answer: async () => {} },
      send: async () => ({ id: 12 }),
      update: async (patch) => {
        if (patch.createdEventId) users.updateGoogleToken(OWNER, 'scene-replacement-connection');
        Object.assign(state, patch);
      },
      goTo: async () => {},
      exit: () => {},
    };
    await runAddEventStep(runtime, {
      eventService: new EventService({ eventRepo: events }),
      onEventCreated: (userId, createdEventId) => schedule(userId, createdEventId, 'create'),
      submissions: new Map(),
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'push-event', action: 'create', userId: OWNER, connectionGeneration: 1 });
    expect(sync.getConnectionGeneration(OWNER)).toBe(2);
  });

  test('group scene creation never marks the master pending for an owner-only push', async () => {
    const schedule = createPushScheduler(sync, events, queue());
    const groupId = -300;
    new GroupMemberRepository(db).upsert(groupId, OWNER);
    const scheduled: number[] = [];
    const state: AddEventRuntime['state'] = {
      title: 'Group scene event',
      startAt: new Date(Date.now() + 86_400_000).toISOString(),
      promptMessageId: 11,
      groupId,
    };
    const runtime: AddEventRuntime = {
      step: 7,
      firstTime: false,
      lang: 'en',
      user: users.findByTelegramId(OWNER)!,
      state,
      params: undefined,
      timezone: 'UTC',
      chatId: groupId,
      message: undefined,
      callback: { data: 'add:confirm', messageId: 11, answer: async () => {} },
      send: async () => ({ id: 12 }),
      update: async (patch) => {
        Object.assign(state, patch);
      },
      goTo: async () => {},
      exit: () => {},
    };
    await runAddEventStep(runtime, {
      eventService: new EventService({ eventRepo: events }),
      onEventCreated: (userId, id) => {
        expect(events.findById(id, userId)).toMatchObject({ owner_type: 'group', group_id: groupId });
        scheduled.push(id);
        return schedule(userId, id, 'create');
      },
      submissions: new Map(),
    });
    expect(state.createdEventId).toBeNumber();
    const saved = events.findByIdInGroup(state.createdEventId!, groupId)!;
    expect(scheduled).toEqual([saved.id]);
    expect(saved.owner_type).toBe('group');
    expect(saved.sync_status).toBe('local_only');
    expect(jobs).toEqual([]);
    expect(mayPullLinkedCopy(saved, {})).toBe(true);
  });

  test('participant update acknowledgement and its receipt roll back together', async () => {
    copies.updateSyncFields(GUEST, eventId, { sync_status: 'pending_push', google_etag: '"before"' });
    const logSync = sync.logSync.bind(sync);
    sync.logSync = () => {
      throw new Error('Synthetic receipt write failure');
    };
    try {
      await expect(
        service().pushParticipantEvent(
          makeGoogleApi({ updateEvent: async () => ({ id: 'guest-old-copy', etag: '"after"' }) }),
          GUEST,
          eventId,
          'update',
          { connectionGeneration: 1 },
        ),
      ).rejects.toThrow('Synthetic receipt write failure');
      expect(copies.getByUserAndEvent(GUEST, eventId)).toMatchObject({
        google_event_id: 'guest-old-copy',
        google_etag: '"before"',
        sync_status: 'pending_push',
      });
    } finally {
      sync.logSync = logSync;
    }
  });

  test('stale unsent creates and updates do not create permanent reconciliation jobs', async () => {
    const owner = createPushScheduler(sync, events, queue());
    const participant = createParticipantPushScheduler(sync, copies, queue());
    users.updateGoogleToken(OWNER, 'replacement-owner');
    users.updateGoogleToken(GUEST, 'replacement-participant');
    for (const action of ['create', 'update'] as const) {
      await owner(OWNER, eventId, action, { connectionGeneration: 1 });
      await participant(GUEST, eventId, action, { connectionGeneration: 1 });
    }
    expect(jobs).toEqual([]);
    expect(copies.getByUserAndEvent(GUEST, eventId)?.sync_status).toBe('synced');
  });

  test('a decline during participant create retains the confirmed target without resurrecting its mapping', async () => {
    copies.delete(GUEST, eventId);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = service().pushParticipantEvent(
      makeGoogleApi({
        findBotEventCopies: async () => [],
        insertEvent: async () => {
          entered.resolve();
          await release.promise;
          return { id: 'created-before-decline-response', etag: '"old"' };
        },
      }),
      GUEST,
      eventId,
      'create',
      { connectionGeneration: 1 },
    );
    try {
      await awaitOperationBoundary(entered.promise, pending);
      participants.updateStatus(eventId, GUEST, 'declined');
      release.resolve();
      expect(await pending).toBe('retained_for_reconciliation');
      expect(copies.getByUserAndEvent(GUEST, eventId)).toBeNull();
      expect(participants.findByEventAndUser(eventId, GUEST)?.status).toBe('declined');
      const receipt = sync.getRecentLogs(GUEST, 1)[0]!;
      expect(receipt.google_event_id).toBe('created-before-decline-response');
      expect(GooglePushAckReceiptCodec.parse(receipt.details!)).toMatchObject({
        kind: 'google_push_ack',
        targetKind: 'participant',
        outcome: 'participation_changed',
        connectionGeneration: 1,
        calendarId: 'primary',
        requiresReconciliation: true,
      });
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });

  test('participant delete uses its captured target and leaves a different current mapping intact', async () => {
    const calls: string[][] = [];
    const result = await service().pushParticipantEvent(
      makeGoogleApi({
        deleteEvent: async (calendarId, id) => {
          calls.push([calendarId, id]);
        },
      }),
      GUEST,
      eventId,
      'delete',
      {
        googleEventId: 'previous-copy',
        calendarId: 'previous-calendar',
        connectionGeneration: 1,
      },
    );
    expect(calls).toEqual([['previous-calendar', 'previous-copy']]);
    expect(copies.getByUserAndEvent(GUEST, eventId)?.google_event_id).toBe('guest-old-copy');
    expect(result).toBe('retained_for_reconciliation');
  });

  test('late participant create keeps the old external identity as evidence without replacing the new mapping', async () => {
    copies.delete(GUEST, eventId);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = service().pushParticipantEvent(
      makeGoogleApi({
        findBotEventCopies: async () => [],
        insertEvent: async () => {
          entered.resolve();
          await release.promise;
          return { id: 'old-account-created-copy', etag: '"old"' };
        },
      }),
      GUEST,
      eventId,
      'create',
      { connectionGeneration: 1 },
    );
    try {
      await awaitOperationBoundary(entered.promise, pending);
      replaceGuest();
      release.resolve();
      expect(await pending).toBe('retained_for_reconciliation');
      expect(copies.getByUserAndEvent(GUEST, eventId)).toMatchObject({
        google_event_id: 'guest-new-copy',
        google_etag: '"new"',
      });
      const receipt = sync.getRecentLogs(GUEST, 1)[0]!;
      expect(receipt.google_event_id).toBe('old-account-created-copy');
      expect(GooglePushAckReceiptCodec.parse(receipt.details!)).toMatchObject({
        kind: 'google_push_ack',
        targetKind: 'participant',
        outcome: 'connection_changed',
        connectionGeneration: 1,
        calendarId: 'primary',
        requiresReconciliation: true,
      });
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });

  test('participant update uses its saved calendar and a late response cannot settle the replacement connection', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[][] = [];
    const pending = service().pushParticipantEvent(
      makeGoogleApi({
        updateEvent: async (calendarId, id) => {
          calls.push([calendarId, id]);
          entered.resolve();
          await release.promise;
          return { etag: '"old-response"' };
        },
      }),
      GUEST,
      eventId,
      'update',
      { connectionGeneration: 1 },
    );
    try {
      await awaitOperationBoundary(entered.promise, pending);
      replaceGuest();
      release.resolve();
      expect(await pending).toBe('retained_for_reconciliation');
      expect(calls).toEqual([['guest-old-calendar', 'guest-old-copy']]);
      expect(copies.getByUserAndEvent(GUEST, eventId)).toMatchObject({
        google_event_id: 'guest-new-copy',
        google_etag: '"new"',
      });
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });
});
