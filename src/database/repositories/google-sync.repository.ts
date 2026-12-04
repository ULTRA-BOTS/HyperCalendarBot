// src/database/repositories/google-sync.repository.ts
import type { Database } from 'bun:sqlite';
import type { GoogleSyncState, SyncLogEntry } from '../types.ts';

interface LogSyncData {
  user_id: number;
  event_id?: number;
  google_event_id?: string;
  direction: 'push' | 'pull';
  action: 'create' | 'update' | 'delete' | 'conflict_resolve';
  details?: string;
}

export class GoogleSyncRepository {
  constructor(private db: Database) {}

  getSyncState(userId: number): GoogleSyncState | null {
    return this.db.prepare('SELECT * FROM google_sync_state WHERE user_id = ?').get(userId) as GoogleSyncState | null;
  }

  upsertSyncState(userId: number, scopes: string): void {
    this.db
      .prepare(`
      INSERT INTO google_sync_state (user_id, scopes)
      VALUES (?, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        status = 'active',
        scopes = excluded.scopes,
        updated_at = datetime('now')
    `)
      .run(userId, scopes);
  }

  /** Credential instance, independent of access-token refresh and the disposable sync-state row. */
  getConnectionGeneration(userId: number): number | null {
    return (
      this.db
        .query<{ generation: number }, [number]>(
          'SELECT google_connection_generation AS generation FROM users WHERE telegram_id = ?',
        )
        .get(userId)?.generation ?? null
    );
  }

  updateAccessToken(userId: number, accessToken: string, expiresAt: string, connectionGeneration?: number): void {
    this.db
      .prepare(`
      UPDATE google_sync_state
      SET access_token = ?, expires_at = ?, updated_at = datetime('now')
      WHERE user_id = ? AND (? IS NULL OR EXISTS (
        SELECT 1 FROM users WHERE telegram_id = google_sync_state.user_id AND google_connection_generation = ?
      ))
    `)
      .run(accessToken, expiresAt, userId, connectionGeneration ?? null, connectionGeneration ?? null);
  }

  markRevoked(userId: number, connectionGeneration?: number): boolean {
    return (
      this.db
        .prepare(`
      UPDATE google_sync_state SET status = 'revoked', updated_at = datetime('now')
      WHERE user_id = ? AND (? IS NULL OR EXISTS (
        SELECT 1 FROM users WHERE telegram_id = google_sync_state.user_id AND google_connection_generation = ?
      ))
    `)
        .run(userId, connectionGeneration ?? null, connectionGeneration ?? null).changes > 0
    );
  }

  deleteSyncState(userId: number): void {
    this.db.prepare('DELETE FROM google_sync_state WHERE user_id = ?').run(userId);
  }

  getActiveUsers(): number[] {
    const rows = this.db.prepare("SELECT user_id FROM google_sync_state WHERE status = 'active'").all() as {
      user_id: number;
    }[];
    return rows.map((r) => r.user_id);
  }

  logSync(data: LogSyncData): void {
    this.db
      .prepare(`
      INSERT INTO sync_log (user_id, event_id, google_event_id, direction, action, details)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(
        data.user_id,
        data.event_id ?? null,
        data.google_event_id ?? null,
        data.direction,
        data.action,
        data.details ?? null,
      );
  }

  getRecentLogs(userId: number, limit: number): SyncLogEntry[] {
    return this.db
      .prepare('SELECT * FROM sync_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(userId, limit) as SyncLogEntry[];
  }

  getLogById(id: number): SyncLogEntry | null {
    return this.db.query<SyncLogEntry, [number]>('SELECT * FROM sync_log WHERE id = ?').get(id);
  }

  findUnresolvedPushFailure(userId: number, jobId: string): SyncLogEntry | null {
    return this.db
      .query<SyncLogEntry, [number, string]>(`SELECT * FROM sync_log WHERE user_id = ?
      AND CASE WHEN json_valid(details) THEN
        json_extract(details, '$.kind') = 'push_failed'
        AND json_extract(details, '$.jobId') = ?
        AND json_extract(details, '$.resolvedAt') IS NULL
      ELSE 0 END
      ORDER BY id DESC LIMIT 1`)
      .get(userId, jobId);
  }

  findPushReconciliation(userId: number, jobId: string, observationJson: string): SyncLogEntry | null {
    return this.db
      .query<SyncLogEntry, [number, string, string]>(`SELECT * FROM sync_log WHERE user_id = ?
      AND CASE WHEN json_valid(details) THEN
        json_extract(details, '$.kind') = 'google_push_reconciliation'
        AND json_extract(details, '$.jobId') = ?
        AND json_extract(details, '$.resolvedAt') IS NULL
        AND details = ?
      ELSE 0 END ORDER BY id DESC LIMIT 1`)
      .get(userId, jobId, observationJson);
  }

  resolvePushFailure(id: number): void {
    this.db
      .prepare(`UPDATE sync_log SET details = json_set(details, '$.resolvedAt', datetime('now'))
      WHERE id = ? AND CASE WHEN json_valid(details) THEN json_extract(details, '$.kind') = 'push_failed' ELSE 0 END`)
      .run(id);
  }

  pruneOldLogs(daysOld: number): void {
    // Local supersession does not settle external cleanup, including old receipts without the explicit flag.
    // An unresolved external delete may have no domain row or retained Redis job. Keep its repair payload.
    this.db
      .prepare(`DELETE FROM sync_log WHERE created_at < datetime('now', '-' || ? || ' days')
      AND NOT CASE WHEN json_valid(details) THEN COALESCE(
        json_extract(details, '$.resolvedAt') IS NULL AND (
          (json_extract(details, '$.kind') = 'push_failed' AND (
            json_extract(details, '$.superseded') = 0
            OR json_extract(details, '$.requiresReconciliation') = 1
            OR json_extract(details, '$.payload.action') = 'delete'
          ))
          OR (json_extract(details, '$.kind') IN ('google_push_ack', 'google_push_reconciliation')
            AND json_extract(details, '$.requiresReconciliation') = 1)
        ), 0)
      ELSE 0 END`)
      .run(daysOld);
  }
}
