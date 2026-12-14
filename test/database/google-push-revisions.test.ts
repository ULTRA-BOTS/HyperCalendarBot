import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { EnvConfig } from '../../src/config/env.ts';
import { migrations } from '../../src/database/migrations.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { GooglePushRepository } from '../../src/database/repositories/google-push.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { UserRepository } from '../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../src/database/schema.ts';
import { GoogleOAuthService } from '../../src/services/google/oauth.ts';
import { GooglePushFailures, PushFailureReceiptCodec } from '../../src/services/google/push-failure.ts';
import { encrypt } from '../../src/utils/crypto.ts';
import { partialOf } from '../services/ai/partial-stubs.ts';

const USER = 9220;

describe('Google push revision storage', () => {
  let db: Database;
  let events: EventRepository;
  let users: UserRepository;
  let sync: GoogleSyncRepository;
  let pushes: GooglePushRepository;
  let id: number;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, migrations);
    users = new UserRepository(db);
    users.create({ telegram_id: USER });
    users.updateGoogleToken(USER, 'synthetic-credential-one');
    sync = new GoogleSyncRepository(db);
    sync.upsertSyncState(USER, 'synthetic-scope');
    events = new EventRepository(db);
    pushes = new GooglePushRepository(db);
    id = events.create({
      user_id: USER,
      title: 'Synthetic series',
      start_at: new Date(Date.now() + 86_400_000).toISOString(),
      timezone: 'UTC',
      recurrence_rule: 'RRULE:FREQ=DAILY',
    }).id;
    events.updateSyncFields(id, { sync_status: 'pending_push' });
  });

  afterEach(() => db.close());

  function version() {
    return db
      .query<{ revision: number; binding: number; marker: number }, [number]>(
        'SELECT google_push_revision AS revision, google_binding_generation AS binding, sync_version AS marker FROM events WHERE id = ?',
      )
      .get(id)!;
  }

  test('raw SQL ABA writes advance the revision without rewriting the Google marker', () => {
    const before = version();
    db.query('UPDATE events SET title = ? WHERE id = ?').run('Intermediate title', id);
    db.query('UPDATE events SET title = ? WHERE id = ?').run('Synthetic series', id);
    expect(version()).toEqual({ ...before, revision: before.revision + 2 });
    events.update(id, USER, { title: 'Synthetic series' });
    expect(version().revision).toBe(before.revision + 2);
  });

  test('location confirmation, recurrence edits and deletion each invalidate a sent snapshot', () => {
    const before = version().revision;
    events.updateLocationFields(id, {
      resolved_address: 'Synthetic address',
      latitude: 1,
      longitude: 2,
      google_maps_url: 'https://maps.example.invalid/synthetic',
      location_verified: 1,
      venue_name: 'Synthetic venue',
    });
    expect(version().revision).toBeGreaterThan(before);
    const placeRevision = version().revision;
    events.setRecurrenceUntil(id, new Date(Date.now() + 7 * 86_400_000).toISOString());
    expect(version().revision).toBeGreaterThan(placeRevision);
    const recurrenceRevision = version().revision;
    events.remove(id, USER);
    expect(version().revision).toBeGreaterThan(recurrenceRevision);
    expect(events.findById(id, USER)).toBeNull();
  });

  test('acknowledgement fields do not masquerade as a local payload edit', () => {
    const before = version();
    events.updateSyncFields(id, {
      google_etag: '"synthetic-etag"',
      last_synced_at: new Date().toISOString(),
      sync_status: 'synced',
    });
    expect(version()).toEqual(before);
    events.updateSyncFields(id, { google_event_id: 'synthetic-copy', google_calendar_id: 'synthetic-calendar' });
    expect(version().revision).toBe(before.revision);
    expect(version().binding).toBeGreaterThan(before.binding);
  });

  test('the receipt and confirmed link roll back together if receipt persistence fails', () => {
    const snapshot = pushes.findPending(id, USER)!;
    expect(() =>
      pushes.acknowledge(snapshot, { id: 'synthetic-copy', calendarId: 'primary' }, () => {
        throw new Error('synthetic receipt disk failure');
      }),
    ).toThrow('synthetic receipt disk failure');
    expect(events.findById(id, USER)!).toMatchObject({ google_event_id: null, sync_status: 'pending_push' });
    expect(version().binding).toBe(snapshot.google_binding_generation);
  });

  test('access-token refresh retains the generation; a stale refresh cannot overwrite a reconnect', () => {
    const original = sync.getConnectionGeneration(USER)!;
    sync.updateAccessToken(USER, 'synthetic-access-one', 'synthetic-expiry', original);
    expect(sync.getConnectionGeneration(USER)).toBe(original);
    users.clearGoogleToken(USER);
    sync.deleteSyncState(USER);
    users.updateGoogleToken(USER, 'synthetic-credential-two');
    sync.upsertSyncState(USER, 'synthetic-scope');
    const reconnected = sync.getConnectionGeneration(USER)!;
    expect(reconnected).toBeGreaterThan(original);
    sync.updateAccessToken(USER, 'synthetic-current-access', 'synthetic-current-expiry', reconnected);
    sync.updateAccessToken(USER, 'synthetic-stale-access', 'synthetic-old-expiry', original);
    expect(sync.getSyncState(USER)!.access_token).toBe('synthetic-current-access');
    expect(sync.getConnectionGeneration(USER)).toBe(reconnected);
  });

  test('an old real OAuth client cannot persist its late token event into a replacement account', async () => {
    const key = '0'.repeat(64);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    users.updateGoogleToken(USER, encrypt('synthetic-refresh-one', key));
    sync.updateAccessToken(USER, 'synthetic-old-access', expiresAt, sync.getConnectionGeneration(USER)!);
    const config = partialOf<EnvConfig>('config', {
      GOOGLE_CLIENT_ID: 'synthetic-client',
      GOOGLE_CLIENT_SECRET: 'synthetic-secret',
      GOOGLE_REDIRECT_URI: 'https://example.invalid/callback',
      ENCRYPTION_KEY: key,
    });
    const oauth = new GoogleOAuthService(config, users, sync);
    const client = await oauth.getAuthClient(USER);
    users.updateGoogleToken(USER, encrypt('synthetic-refresh-two', key));
    sync.updateAccessToken(USER, 'synthetic-current-access', expiresAt, sync.getConnectionGeneration(USER)!);
    client.emit('tokens', { access_token: 'synthetic-late-access', expiry_date: Date.now() + 3_600_000 });
    expect(sync.getSyncState(USER)!.access_token).toBe('synthetic-current-access');
  });

  test('a stale account error cannot revoke a replacement connection', () => {
    const previous = sync.getConnectionGeneration(USER)!;
    users.updateGoogleToken(USER, 'synthetic-new-credential');
    const current = sync.getConnectionGeneration(USER)!;
    expect(sync.markRevoked(USER, previous)).toBe(false);
    expect(sync.getSyncState(USER)!.status).toBe('active');
    expect(sync.markRevoked(USER, current)).toBe(true);
    expect(sync.getSyncState(USER)!.status).toBe('revoked');
  });

  test('a delayed terminal failure cannot fail a newer ABA revision', async () => {
    const notices: string[] = [];
    const failures = new GooglePushFailures({
      db,
      eventRepo: events,
      syncRepo: sync,
      sendMessage: async (_userId, text) => {
        notices.push(text);
      },
    });
    const attempt = failures.capture({ type: 'push-event', userId: USER, eventId: id, action: 'create' });
    events.update(id, USER, { title: 'Intermediate title' });
    events.update(id, USER, { title: 'Synthetic series' });
    await failures.record(attempt, 'synthetic-stale-failure', 5, new Error('synthetic failure'));
    expect(events.findById(id, USER)!.sync_status).toBe('pending_push');
    expect(notices).toHaveLength(0);
    const receipt = PushFailureReceiptCodec.parse(sync.getRecentLogs(USER, 1)[0]!.details!);
    expect(receipt.superseded).toBe(true);
    expect(receipt.localVersion!.revision).toBeLessThan(version().revision);
  });

  test('nonce-only credential storage is not a reconnect; the explicit connection method is', () => {
    const original = sync.getConnectionGeneration(USER)!;
    db.query('UPDATE users SET google_refresh_token_enc = ? WHERE telegram_id = ?').run(
      'synthetic-reencrypted-by-maintenance',
      USER,
    );
    expect(sync.getConnectionGeneration(USER)).toBe(original);
    users.updateGoogleToken(USER, 'synthetic-reencrypted-by-maintenance');
    expect(sync.getConnectionGeneration(USER)).toBe(original + 1);
  });

  test('unresolved late-success evidence survives ordinary sync-log retention', () => {
    const snapshot = pushes.findPending(id, USER)!;
    events.remove(id, USER);
    pushes.acknowledge(snapshot, { id: 'synthetic-copy', calendarId: 'primary' }, (acknowledgement) => {
      sync.logSync({
        user_id: USER,
        event_id: id,
        google_event_id: 'synthetic-copy',
        direction: 'push',
        action: 'create',
        details: JSON.stringify({ kind: 'google_push_ack', ...acknowledgement }),
      });
    });
    db.query("UPDATE sync_log SET created_at = datetime('now', '-100 days')").run();
    sync.pruneOldLogs(30);
    expect(sync.getRecentLogs(USER, 10)).toHaveLength(1);
    expect(events.findByIdIncludingSoftDeleted(id, USER)!.google_event_id).toBe('synthetic-copy');
  });
});
