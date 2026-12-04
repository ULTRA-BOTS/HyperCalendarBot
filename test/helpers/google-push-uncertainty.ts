import type { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import type { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { PushFailureReceiptCodec } from '../../src/services/google/push-failure.ts';
import type { GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';
import { GooglePushReconciliationReceiptCodec } from './google-push-receipts.ts';

export function expectUncertainPushRetained(
  db: Database,
  sync: GoogleSyncRepository,
  data: GoogleSyncJobData,
  reason: 'connection_changed' | 'connection_unavailable',
): void {
  db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
  sync.pruneOldLogs(30);
  const logs = sync.getRecentLogs(data.userId, 10);
  expect(logs).toHaveLength(1);
  expect(GooglePushReconciliationReceiptCodec.parse(logs[0]!.details!)).toMatchObject({
    reason,
    attemptPhase: 'not_started',
    requiresReconciliation: true,
    payload: data,
  });
}

export function expectSupersededDeleteRetained(
  db: Database,
  sync: GoogleSyncRepository,
  data: GoogleSyncJobData,
): void {
  const recorded = sync.getRecentLogs(data.userId, 10)[0]!;
  const receipt = PushFailureReceiptCodec.parse(recorded.details!);
  expect(receipt).toMatchObject({
    payload: data,
    code: 404,
    superseded: true,
    requiresReconciliation: true,
  });
  // The same unresolved obligation from an older binary lacks the new explicit flag.
  sync.logSync({
    user_id: data.userId,
    event_id: data.eventId,
    google_event_id: data.googleEventId,
    direction: 'push',
    action: 'delete',
    details: JSON.stringify({ ...receipt, jobId: 'legacy-delete-with-local-aba', requiresReconciliation: undefined }),
  });
  db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
  sync.pruneOldLogs(30);
  expect(sync.getRecentLogs(data.userId, 10)).toHaveLength(2);
  expect(sync.getLogById(recorded.id)?.google_event_id).toBe(data.googleEventId);
}
