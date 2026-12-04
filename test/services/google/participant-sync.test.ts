import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../../src/database/repositories/participant-google-sync.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { SyncService } from '../../../src/services/google/sync-service.ts';
import { GooglePushAckReceiptCodec } from '../../helpers/google-push-receipts.ts';
import { makeGoogleApi } from '../../helpers/google-sync-mocks.ts';

function createMockApi() {
  return {
    listEvents: mock(() => Promise.resolve({ events: [], nextPageToken: null, nextSyncToken: 'tok' })),
    insertEvent: mock(() => Promise.resolve({ id: 'g-participant-1', etag: '"etag-p1"' })),
    updateEvent: mock((_calId: string, eventId: string) => Promise.resolve({ id: eventId, etag: '"etag-upd"' })),
    deleteEvent: mock(() => Promise.resolve()),
    findBotEventCopies: mock(() => Promise.resolve([])),
  };
}

describe('SyncService.pushParticipantEvent', () => {
  let db: Database;
  let eventRepo: EventRepository;
  let syncRepo: GoogleSyncRepository;
  let calendarRepo: GoogleCalendarRepository;
  let participantSyncRepo: ParticipantGoogleSyncRepository;
  let service: SyncService;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    // Owner user
    db.run("INSERT INTO users (telegram_id, username) VALUES (1, 'owner')");
    // Participant user
    db.run("INSERT INTO users (telegram_id, username) VALUES (2, 'participant')");
    // Event owned by user 1
    db.run(
      `INSERT INTO events (user_id, title, start_at, end_at, timezone, all_day, sync_status, sync_version)
       VALUES (1, 'Team Meeting', '2026-04-10T10:00:00Z', '2026-04-10T11:00:00Z', 'UTC', 0, 'synced', 1)`,
    );

    eventRepo = new EventRepository(db);
    syncRepo = new GoogleSyncRepository(db);
    calendarRepo = new GoogleCalendarRepository(db);
    participantSyncRepo = new ParticipantGoogleSyncRepository(db);
    service = new SyncService(db, eventRepo, syncRepo, calendarRepo);
  });

  test('create pushes event to participant Google Calendar', async () => {
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'create',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );

    expect(api.insertEvent).toHaveBeenCalledTimes(1);
    const [calId, gEvent] = api.insertEvent.mock.calls[0] as unknown as [string, { summary: string }];
    expect(calId).toBe('primary');
    expect(gEvent.summary).toBe('Team Meeting');

    const record = participantSyncRepo.getByUserAndEvent(2, 1);
    expect(record).not.toBeNull();
    expect(record!.google_event_id).toBe('g-participant-1');
    expect(record!.sync_status).toBe('synced');
  });

  test('create with existing sync record updates instead', async () => {
    participantSyncRepo.upsert(2, 1, {
      google_event_id: 'g-existing',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'create',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );

    expect(api.updateEvent).toHaveBeenCalledTimes(1);
    expect(api.insertEvent).not.toHaveBeenCalled();
    const [calId, eventId] = api.updateEvent.mock.calls[0] as unknown as [string, string];
    expect(calId).toBe('primary');
    expect(eventId).toBe('g-existing');
  });

  test('update with existing sync record updates Google event', async () => {
    participantSyncRepo.upsert(2, 1, {
      google_event_id: 'g-existing',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'update',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );

    expect(api.updateEvent).toHaveBeenCalledTimes(1);
    const record = participantSyncRepo.getByUserAndEvent(2, 1);
    expect(record!.sync_status).toBe('synced');
    expect(record!.google_etag).toBe('"etag-upd"');
  });

  test('update without existing sync record creates new Google event', async () => {
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'update',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );

    expect(api.insertEvent).toHaveBeenCalledTimes(1);
    const record = participantSyncRepo.getByUserAndEvent(2, 1);
    expect(record).not.toBeNull();
    expect(record!.google_event_id).toBe('g-participant-1');
  });

  test('delete removes event from Google and cleans up sync record', async () => {
    participantSyncRepo.upsert(2, 1, {
      google_event_id: 'g-to-delete',
      google_calendar_id: 'primary',
      sync_status: 'synced',
    });
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'delete',
      { connectionGeneration: 0, googleEventId: 'g-to-delete', calendarId: 'primary' },
      participantSyncRepo,
    );

    expect(api.deleteEvent).toHaveBeenCalledWith('primary', 'g-to-delete');
    expect(participantSyncRepo.getByUserAndEvent(2, 1)).toBeNull();
  });

  test('delete without an external ID retains an unresolved receipt without a Google write', async () => {
    const api = createMockApi();
    const outcome = await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'delete',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );
    expect(outcome).toBe('retained_for_reconciliation');
    expect(api.deleteEvent).not.toHaveBeenCalled();
    expect(GooglePushAckReceiptCodec.parse(syncRepo.getRecentLogs(2, 1)[0]!.details!)).toMatchObject({
      kind: 'google_push_ack',
      outcome: 'external_id_unknown',
      requiresReconciliation: true,
      connectionGeneration: 0,
    });
  });

  test.each([404, 410])('delete distinguishes access-unknown 404 from already-deleted 410 (%s)', async (code) => {
    participantSyncRepo.upsert(2, 1, {
      google_event_id: 'g-gone',
      google_calendar_id: 'shared-calendar',
      sync_status: 'synced',
    });
    const api = createMockApi();
    const error = Object.assign(new Error('Synthetic delete response'), { code });
    api.deleteEvent.mockImplementation(() => Promise.reject(error));
    const pending = service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'delete',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );
    if (code === 404) {
      await expect(pending).rejects.toBe(error);
      expect(participantSyncRepo.getByUserAndEvent(2, 1)?.google_event_id).toBe('g-gone');
    } else {
      expect(await pending).toBe('confirmed');
      expect(participantSyncRepo.getByUserAndEvent(2, 1)).toBeNull();
    }
  });

  test('create with non-existent event is a no-op', async () => {
    const api = createMockApi();
    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      999,
      'create',
      {
        connectionGeneration: 0,
      },
      participantSyncRepo,
    );

    expect(api.insertEvent).not.toHaveBeenCalled();
  });

  test('sync log is created on push', async () => {
    const api = createMockApi();
    // Need sync state to create logs
    syncRepo.upsertSyncState(2, 'calendar');

    await service.pushParticipantEvent(
      makeGoogleApi(api),
      2,
      1,
      'create',
      { connectionGeneration: 0 },
      participantSyncRepo,
    );

    const logs = syncRepo.getRecentLogs(2, 10);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const log = logs.find((l) => l.details === 'participant_sync');
    expect(log).toBeDefined();
    expect(log!.direction).toBe('push');
    expect(log!.action).toBe('create');
  });
});
