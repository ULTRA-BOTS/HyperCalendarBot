// #692: a late Google acknowledgement belongs to the version and connection that sent it.
// Real SQLite and production SyncService; only the external Calendar transport is replaced.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { calendar_v3 } from 'googleapis';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { BOT_EVENT_MARKER } from '../../../src/services/google/event-mapper.ts';
import { SyncService } from '../../../src/services/google/sync-service.ts';
import { GooglePushAckReceiptCodec } from '../../helpers/google-push-ack-receipt.ts';
import { makeGoogleApi } from '../../helpers/google-sync-mocks.ts';

const USER = 9210;

function delayedGoogle() {
  const copies = new Map<string, calendar_v3.Schema$Event>();
  const writes: { calendarId: string; id: string; body: calendar_v3.Schema$Event }[] = [];
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  let blockNext = false;
  let waitForWrite: Promise<void> = Promise.resolve();
  let gate: Promise<void> = Promise.resolve();
  let inserted = 0;
  const save = async (calendarId: string, id: string, body: calendar_v3.Schema$Event) => {
    const copy = { ...body, id, etag: `"write-${writes.length + 1}"` };
    copies.set(id, copy);
    writes.push({ calendarId, id, body });
    if (blockNext) {
      blockNext = false;
      entered?.();
      await gate;
    }
    return copy;
  };
  return {
    api: makeGoogleApi({
      findBotEventCopies: async (_calendarId, eventId) =>
        [...copies.values()].filter((copy) => copy.extendedProperties?.private?.[BOT_EVENT_MARKER] === String(eventId)),
      insertEvent: async (calendarId, body) => save(calendarId, `synthetic-copy-${++inserted}`, body),
      updateEvent: save,
      deleteEvent: async (_calendarId, id) => {
        copies.delete(id);
        if (blockNext) {
          blockNext = false;
          entered?.();
          await gate;
        }
      },
    }),
    copies,
    writes,
    get inserts() {
      return inserted;
    },
    holdNextWrite() {
      blockNext = true;
      waitForWrite = new Promise<void>((resolve) => {
        entered = resolve;
      });
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return waitForWrite;
    },
    release() {
      release?.();
    },
  };
}

/** Fail at the actual early return/rejection, and always release and settle the suspended request. */
async function duringGoogleWrite<T>(
  google: ReturnType<typeof delayedGoogle>,
  start: () => Promise<T>,
  mutate: () => void,
): Promise<T> {
  const entered = google.holdNextWrite();
  const running = start();
  try {
    await Promise.race([
      entered,
      running.then(() => {
        throw new Error('Google push completed before reaching the expected write');
      }),
    ]);
    mutate();
    google.release();
    return await running;
  } finally {
    google.release();
    // Preserve the original assertion/error while preventing work from escaping into the next fixture.
    await running.catch(() => {});
  }
}

describe('Google push acknowledges a specific local version', () => {
  let db: Database;
  let events: EventRepository;
  let users: UserRepository;
  let sync: GoogleSyncRepository;
  let service: SyncService;
  let eventId: number;
  let google: ReturnType<typeof delayedGoogle>;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    users = new UserRepository(db);
    users.create({ telegram_id: USER, username: 'synthetic_owner' });
    users.updateGoogleToken(USER, 'synthetic-connection-one');
    events = new EventRepository(db);
    sync = new GoogleSyncRepository(db);
    sync.upsertSyncState(USER, 'synthetic-scope');
    service = new SyncService(db, events, sync, new GoogleCalendarRepository(db));
    eventId = events.create({
      user_id: USER,
      title: 'Original title',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'Europe/Belgrade',
      location: 'Original place',
    }).id;
    events.updateSyncFields(eventId, { sync_status: 'pending_push' });
    google = delayedGoogle();
  });

  afterEach(() => db.close());

  test('an edit during create stays pending and updates the same confirmed Google copy', async () => {
    const disposition = await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        events.update(eventId, USER, { title: 'Edited title', location: 'Edited place' });
      },
    );

    const pending = events.findById(eventId, USER)!;
    expect(pending.sync_status).toBe('pending_push');
    expect(disposition).toBe('newer_local_change');
    expect(pending.google_event_id).toBe('synthetic-copy-1');
    expect(pending.google_calendar_id).toBe('primary');
    // Explicit subsequent call proves ID reuse, not durable automatic enqueue/rescheduling.
    expect(await service.pushEvent(google.api, USER, eventId, 'create')).toBe('confirmed');
    expect(google.inserts).toBe(1);
    expect(google.copies.get('synthetic-copy-1')).toMatchObject({ summary: 'Edited title', location: 'Edited place' });
    expect(events.findById(eventId, USER)!.sync_status).toBe('synced');
  });

  test('an empty-string legacy link retains a late create ID after an edit', async () => {
    events.updateSyncFields(eventId, { google_event_id: '' });
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        events.update(eventId, USER, { title: 'Later title' });
      },
    );
    expect(events.findById(eventId, USER)).toMatchObject({
      google_event_id: 'synthetic-copy-1',
      sync_status: 'pending_push',
      title: 'Later title',
    });
    await service.pushEvent(google.api, USER, eventId, 'update');
    expect(google.inserts).toBe(1);
    expect(google.copies.get('synthetic-copy-1')!.summary).toBe('Later title');
  });

  test('an old update acknowledgement cannot settle a later local update', async () => {
    await service.pushEvent(google.api, USER, eventId, 'create');
    events.update(eventId, USER, { title: 'First edit' });
    events.updateSyncFields(eventId, { sync_status: 'pending_push' });
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'update'),
      () => {
        events.update(eventId, USER, { title: 'Second edit' });
      },
    );
    expect(events.findById(eventId, USER)!.sync_status).toBe('pending_push');
    await service.pushEvent(google.api, USER, eventId, 'update');
    expect(google.copies.get('synthetic-copy-1')!.summary).toBe('Second edit');
    expect(events.findById(eventId, USER)!.sync_status).toBe('synced');
  });

  test('an ABA edit is a later revision even when its values return to the old snapshot', async () => {
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        events.update(eventId, USER, { title: 'Intermediate title' });
        events.update(eventId, USER, { title: 'Original title' });
      },
    );
    expect(events.findById(eventId, USER)!.sync_status).toBe('pending_push');
  });

  test('a late create keeps its confirmed id on the deleted tombstone without reviving the event', async () => {
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        expect(events.remove(eventId, USER)).toBe(true);
      },
    );
    expect(events.findById(eventId, USER)).toBeNull();
    const tombstone = events.findByIdIncludingSoftDeleted(eventId, USER)!;
    expect(tombstone.is_deleted).toBe(1);
    expect(tombstone.google_event_id).toBe('synthetic-copy-1');
    expect(tombstone.google_calendar_id).toBe('primary');
    expect(tombstone.sync_status).not.toBe('synced');
    expect(google.copies.size).toBe(1); // Cleanup is a separate durable obligation, never an invented success.
    const receipt = sync.getRecentLogs(USER, 1)[0]!;
    expect(receipt.google_event_id).toBe('synthetic-copy-1');
    expect(GooglePushAckReceiptCodec.parse(receipt.details!)).toMatchObject({
      kind: 'google_push_ack',
      outcome: 'deleted',
      requiresReconciliation: true,
      calendarId: 'primary',
    });
  });

  test('a reconnected account cannot inherit an old connection create acknowledgement', async () => {
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        users.clearGoogleToken(USER);
        sync.deleteSyncState(USER);
        events.clearGoogleSync(USER);
        users.updateGoogleToken(USER, 'synthetic-connection-two');
        sync.upsertSyncState(USER, 'synthetic-scope');
        events.updateSyncFields(eventId, { sync_status: 'pending_push' });
      },
    );
    expect(events.findById(eventId, USER)!).toMatchObject({ google_event_id: null, sync_status: 'pending_push' });
    expect(GooglePushAckReceiptCodec.parse(sync.getRecentLogs(USER, 1)[0]!.details!)).toMatchObject({
      kind: 'google_push_ack',
      outcome: 'connection_changed',
      requiresReconciliation: true,
      calendarId: 'primary',
    });
  });

  test('calendar binding ABA cannot attach a result from the discarded binding', async () => {
    events.updateSyncFields(eventId, { google_calendar_id: 'calendar-one' });
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'create'),
      () => {
        events.updateSyncFields(eventId, { google_calendar_id: 'calendar-two' });
        events.updateSyncFields(eventId, { google_calendar_id: 'calendar-one' });
      },
    );
    expect(events.findById(eventId, USER)!).toMatchObject({ google_event_id: null, sync_status: 'pending_push' });
    expect(google.writes[0]!.calendarId).toBe('calendar-one');
  });

  test('a late delete acknowledgement cannot delete a newer local revision', async () => {
    await service.pushEvent(google.api, USER, eventId, 'create');
    events.updateSyncFields(eventId, { sync_status: 'pending_push' });
    await duringGoogleWrite(
      google,
      () => service.pushEvent(google.api, USER, eventId, 'delete'),
      () => {
        events.update(eventId, USER, { title: 'A later local revision' });
      },
    );
    expect(events.findById(eventId, USER)).toMatchObject({
      title: 'A later local revision',
      sync_status: 'pending_push',
    });
    expect(google.copies.size).toBe(0);
    expect(GooglePushAckReceiptCodec.parse(sync.getRecentLogs(USER, 1)[0]!.details!)).toMatchObject({
      kind: 'google_push_ack',
      outcome: 'newer_local_change',
      requiresReconciliation: true,
    });
  });

  test('a push with no intervening mutation needs one Google write and is settled', async () => {
    await service.pushEvent(google.api, USER, eventId, 'create');
    await service.pushEvent(google.api, USER, eventId, 'create');
    expect(google.writes).toHaveLength(1);
    expect(google.inserts).toBe(1);
    expect(events.findById(eventId, USER)!.sync_status).toBe('synced');
  });
});
