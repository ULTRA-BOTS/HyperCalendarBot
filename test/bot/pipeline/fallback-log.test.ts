import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { recordFallback } from '../../../src/bot/pipeline/fallback-log.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { ActionLogRepository } from '../../../src/database/repositories/action-log.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';

function makeRepo() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, migrations);
  new UserRepository(db).create({ telegram_id: 10, timezone: 'UTC', language: 'en' });
  return new ActionLogRepository(db);
}

describe('recordFallback', () => {
  test('stores a failed row with the source, reason, cut input and detail', () => {
    const repo = makeRepo();
    recordFallback(repo, {
      kind: 'input_fallback',
      source: 'propose_time',
      userId: 10,
      chatId: 10,
      messageId: 5,
      text: 'x'.repeat(300),
      reason: 'unparsed_time',
      detail: 'invitation 1',
    });

    const [row] = repo.query({ user_id: 10, action_type: 'input_fallback' });
    expect(row).toMatchObject({
      action_name: 'propose_time',
      result_summary: 'unparsed_time',
      message_id: 5,
      success: 0,
    });
    expect(row!.input_summary).toHaveLength(200);
    expect(JSON.parse(row!.metadata!)).toEqual({ detail: 'invitation 1' });
  });

  test('a storage failure is swallowed so the user still gets an answer', () => {
    const repo = makeRepo();
    expect(() =>
      recordFallback(repo, {
        kind: 'intent_fallback',
        source: 'day_plans',
        userId: 999, // no such user: the foreign key refuses the row
        chatId: 999,
        text: 'hi',
        reason: 'ABSTAIN',
      }),
    ).not.toThrow();
  });

  test('works without a repository', () => {
    expect(() =>
      recordFallback(undefined, { kind: 'intent_fallback', source: 's', userId: 1, chatId: 1, text: 't', reason: 'r' }),
    ).not.toThrow();
  });
});
