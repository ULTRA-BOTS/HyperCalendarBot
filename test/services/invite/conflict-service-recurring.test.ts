// test/services/invite/conflict-service-recurring.test.ts
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { migrations } from '../../../src/database/migrations.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { SharingSettingsRepository } from '../../../src/database/repositories/sharing-settings.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { ConflictService } from '../../../src/services/invite/conflict-service.ts';

const ORGANIZER = 100;
const INVITEE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC midnight `days` from now; recurring templates start before it so occurrences exist on it. */
function dayAt(days: number, hh: number, mm = 0): string {
  const d = new Date(Date.now() + days * DAY_MS);
  d.setUTCHours(hh, mm, 0, 0);
  return d.toISOString();
}

describe('ConflictService recurring events (#121)', () => {
  let db: Database;
  let eventRepo: EventRepository;
  let service: ConflictService;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    const users = new UserRepository(db);
    users.create({ telegram_id: ORGANIZER });
    users.create({ telegram_id: INVITEE });
    eventRepo = new EventRepository(db);
    service = new ConflictService(eventRepo, users);
  });

  function standup(rule: string): number {
    return eventRepo.create({
      user_id: INVITEE,
      title: 'Standup',
      start_at: dayAt(-14, 10),
      end_at: dayAt(-14, 10, 30),
      timezone: 'UTC',
      recurrence_rule: rule,
    }).id;
  }

  function check(start: string, end: string) {
    return service.checkConflicts(ORGANIZER, [INVITEE], start, end, 'UTC')[0]!;
  }

  test('a daily standup occurrence overlapping the slot is a conflict', () => {
    standup('FREQ=DAILY');
    const result = check(dayAt(5, 10, 15), dayAt(5, 11));
    expect(result.hasConflict).toBe(true);
    expect(result.conflictingEvents).toEqual([{ title: null, startAt: dayAt(5, 10), endAt: dayAt(5, 10, 30) }]);
  });

  test('a weekly standup is detected on its weekday only', () => {
    standup('FREQ=WEEKLY');
    expect(check(dayAt(7, 10), dayAt(7, 11)).hasConflict).toBe(true);
    expect(check(dayAt(10, 10), dayAt(10, 11)).hasConflict).toBe(false);
  });

  test('a cancelled occurrence does not conflict', () => {
    const id = standup('FREQ=DAILY');
    eventRepo.createException(id, {
      user_id: INVITEE,
      title: 'Standup',
      start_at: dayAt(5, 10),
      timezone: 'UTC',
      original_start_at: dayAt(5, 10),
      is_cancelled: true,
    });
    expect(check(dayAt(5, 10), dayAt(5, 11)).hasConflict).toBe(false);
  });

  test('a moved occurrence conflicts at its new time, not the original one', () => {
    const id = standup('FREQ=DAILY');
    eventRepo.createException(id, {
      user_id: INVITEE,
      title: 'Standup',
      start_at: dayAt(5, 18),
      end_at: dayAt(5, 18, 30),
      timezone: 'UTC',
      original_start_at: dayAt(5, 10),
    });
    expect(check(dayAt(5, 10), dayAt(5, 11)).hasConflict).toBe(false);
    const moved = check(dayAt(5, 18), dayAt(5, 19));
    expect(moved.conflictingEvents).toEqual([{ title: null, startAt: dayAt(5, 18), endAt: dayAt(5, 18, 30) }]);
  });

  test('a moved occurrence without end_at uses the template duration', () => {
    const id = eventRepo.create({
      user_id: INVITEE,
      title: 'Workshop',
      start_at: dayAt(-14, 9),
      end_at: dayAt(-14, 11),
      timezone: 'UTC',
      recurrence_rule: 'FREQ=DAILY',
    }).id;
    eventRepo.createException(id, {
      user_id: INVITEE,
      title: 'Workshop',
      start_at: dayAt(5, 14),
      timezone: 'UTC',
      original_start_at: dayAt(5, 9),
    });
    const result = check(dayAt(5, 15, 30), dayAt(5, 16));
    expect(result.conflictingEvents).toContainEqual({ title: null, startAt: dayAt(5, 14), endAt: dayAt(5, 16) });
  });

  test('a private recurring series of the invitee is hidden from the organizer', () => {
    const id = standup('FREQ=DAILY');
    new SharingSettingsRepository(db).setEventVisibility(id, 'private');
    expect(check(dayAt(5, 10), dayAt(5, 11)).hasConflict).toBe(false);
  });

  test('one-off events are still detected', () => {
    eventRepo.create({
      user_id: INVITEE,
      title: 'Dentist',
      start_at: dayAt(5, 10),
      end_at: dayAt(5, 11),
      timezone: 'UTC',
    });
    const result = check(dayAt(5, 10, 30), dayAt(5, 11, 30));
    expect(result.conflictingEvents).toEqual([{ title: null, startAt: dayAt(5, 10), endAt: dayAt(5, 11) }]);
  });
});
