// test/services/google/owner-push-race.test.ts
// An edit made while the owner's Google copy is still being inserted must reach Google (#692).
// Real SQLite repositories, the real push scheduler over a recording queue drained one job at a time
// (the worker runs with concurrency 1), and the real SyncService pushing to a fake Google calendar
// whose insert can be held open.
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import type { Queue } from 'bullmq';
import type { calendar_v3 } from 'googleapis';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { GoogleCalendarRepository } from '../../../src/database/repositories/google-calendar.repository.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { GoogleCalendarApi } from '../../../src/services/google/calendar-api.ts';
import { createPushScheduler } from '../../../src/services/google/push-scheduler.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { SyncService } from '../../../src/services/google/sync-service.ts';

const OWNER_ID = 1001;

/** A Google calendar kept in memory; `holdNextInsert` keeps the next insert in flight until released. */
class FakeGoogleCalendar {
  readonly events = new Map<string, calendar_v3.Schema$Event>();
  inserts = 0;
  updates = 0;
  private nextId = 1;
  private hold: { started: () => void; released: Promise<void> } | null = null;

  holdNextInsert(): { release: () => void; started: Promise<void> } {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      this.hold = { started: resolve, released };
    });
    return { release, started };
  }

  async insertEvent(_calendarId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event> {
    this.inserts++;
    const id = `g-${this.nextId++}`;
    const stored = { ...event, id, etag: `"etag-${id}-1"` };
    const hold = this.hold;
    this.hold = null;
    if (hold) {
      hold.started();
      await hold.released;
    }
    this.events.set(id, stored);
    return stored;
  }

  async updateEvent(
    _calendarId: string,
    eventId: string,
    event: calendar_v3.Schema$Event,
  ): Promise<calendar_v3.Schema$Event> {
    this.updates++;
    if (!this.events.has(eventId)) throw Object.assign(new Error('Not Found'), { code: 404 });
    const stored = { ...event, id: eventId, etag: `"etag-${eventId}-${this.updates + 1}"` };
    this.events.set(eventId, stored);
    return stored;
  }
}

/** The service only calls insertEvent/updateEvent here. */
function asApi(fake: FakeGoogleCalendar): GoogleCalendarApi {
  return fake as unknown as GoogleCalendarApi;
}

let db: Database;
afterEach(() => db.close());

function setup() {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  new UserRepository(db).create({ telegram_id: OWNER_ID, language: 'en', timezone: 'UTC' });
  const syncRepo = new GoogleSyncRepository(db);
  syncRepo.upsertSyncState(OWNER_ID, 'calendar');
  const eventRepo = new EventRepository(db);
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const event = eventRepo.create({
    user_id: OWNER_ID,
    title: 'Dinner',
    start_at: start.toISOString(),
    end_at: new Date(start.getTime() + 60 * 60 * 1000).toISOString(),
    timezone: 'UTC',
    location: 'Kafana Sunce',
  });

  const jobs: GoogleSyncJobData[] = [];
  const recordingQueue = {
    add: async (_name: string, data: GoogleSyncJobData) => {
      jobs.push(data);
    },
  };
  // The scheduler only calls `add`
  const schedulePush = createPushScheduler(syncRepo, eventRepo, recordingQueue as unknown as Queue<GoogleSyncJobData>);
  const service = new SyncService(db, eventRepo, syncRepo, new GoogleCalendarRepository(db));
  const google = new FakeGoogleCalendar();

  /** Runs one queued push job the way the worker does. */
  async function runJob(job: GoogleSyncJobData): Promise<void> {
    if (!job.eventId || !job.action) throw new Error('push job without eventId/action');
    await service.pushEvent(asApi(google), job.userId, job.eventId, job.action);
  }

  async function drain(): Promise<void> {
    while (jobs.length > 0) {
      const job = jobs.shift();
      if (job) await runJob(job);
    }
  }

  return { eventRepo, event, jobs, schedulePush, google, runJob, drain };
}

describe('owner Google push — edit while the copy is being created (#692)', () => {
  test('a title edit during the in-flight insert reaches Google and the event ends synced', async () => {
    const { eventRepo, event, jobs, schedulePush, google, runJob, drain } = setup();
    await schedulePush(OWNER_ID, event.id, 'create');
    const first = jobs.shift();
    if (!first) throw new Error('create job not queued');

    const insert = google.holdNextInsert();
    const running = runJob(first);
    await insert.started;

    // The creator renames the event while Google is still creating the copy
    eventRepo.update(event.id, OWNER_ID, { title: 'Dinner with Ana' });
    await schedulePush(OWNER_ID, event.id, 'update');

    insert.release();
    await running;
    await drain();

    expect(google.inserts).toBe(1);
    expect([...google.events.values()].map((e) => e.summary)).toEqual(['Dinner with Ana']);
    const after = eventRepo.findById(event.id, OWNER_ID);
    expect(after?.google_event_id).toBe('g-1');
    expect(after?.sync_status).toBe('synced');
  });

  test('a confirmed place during the in-flight insert reaches Google', async () => {
    const { eventRepo, event, jobs, schedulePush, google, runJob, drain } = setup();
    await schedulePush(OWNER_ID, event.id, 'create');
    const first = jobs.shift();
    if (!first) throw new Error('create job not queued');

    const insert = google.holdNextInsert();
    const running = runJob(first);
    await insert.started;

    eventRepo.update(event.id, OWNER_ID, { location: 'Dunavska 1, Belgrade, Serbia' });
    await schedulePush(OWNER_ID, event.id, 'update');

    insert.release();
    await running;
    await drain();

    expect(google.inserts).toBe(1);
    expect([...google.events.values()].map((e) => e.location)).toEqual(['Dunavska 1, Belgrade, Serbia']);
    expect(eventRepo.findById(event.id, OWNER_ID)?.sync_status).toBe('synced');
  });

  test('with no change during the insert exactly one Google write is made', async () => {
    const { eventRepo, event, schedulePush, google, drain } = setup();
    await schedulePush(OWNER_ID, event.id, 'create');
    await drain();

    expect(google.inserts + google.updates).toBe(1);
    const after = eventRepo.findById(event.id, OWNER_ID);
    expect(after?.google_event_id).toBe('g-1');
    expect(after?.sync_status).toBe('synced');
  });

  test('a create job that runs after the copy exists updates it instead of inserting a second copy', async () => {
    const { eventRepo, event, jobs, schedulePush, google, runJob } = setup();
    // Two create jobs are queued before either runs
    await schedulePush(OWNER_ID, event.id, 'create');
    eventRepo.update(event.id, OWNER_ID, { title: 'Dinner at 8' });
    await schedulePush(OWNER_ID, event.id, 'create');
    expect(jobs.map((j) => j.action)).toEqual(['create', 'create']);

    for (const job of jobs.splice(0)) await runJob(job);

    expect(google.inserts).toBe(1);
    expect([...google.events.values()].map((e) => e.summary)).toEqual(['Dinner at 8']);
    expect(eventRepo.findById(event.id, OWNER_ID)?.sync_status).toBe('synced');
  });

  test('an update of an event that has no Google copy yet inserts one', async () => {
    const { eventRepo, event, schedulePush, google, drain } = setup();
    await schedulePush(OWNER_ID, event.id, 'update');
    await drain();

    expect(google.inserts).toBe(1);
    const after = eventRepo.findById(event.id, OWNER_ID);
    expect(after?.google_event_id).toBe('g-1');
    expect(after?.sync_status).toBe('synced');
  });
});
