import type { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import type { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { PushFailureReceiptCodec } from '../../src/services/google/push-failure.ts';
import type { GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';
import { GooglePushAckReceiptCodec, GooglePushReconciliationReceiptCodec } from './google-push-receipts.ts';

export function agePruneAndAssertUncertainPush(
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

export function seedLegacyDeleteAndAssertRetention(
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

export type DeleteCaptureScenario =
  | 'existing_participant_binding'
  | 'new_participant_binding'
  | 'owner_binding'
  | 'owner_default_binding';

export function expectLearnedDeletionTarget(
  scenario: DeleteCaptureScenario,
  queued: GoogleSyncJobData[],
  sync: GoogleSyncRepository,
  participantId: number,
  creatingUser: number,
  ownerCreate: boolean,
) {
  expect(queued.filter((data) => data.googleEventId === 'confirmed-during-enqueue')).toEqual([]);
  const unknownBinding = scenario === 'new_participant_binding';
  const matches = sync.getRecentLogs(creatingUser, 10).filter((row) => {
    const decoded = GooglePushAckReceiptCodec.safeParse(row.details);
    if (!decoded.success || row.google_event_id !== 'confirmed-during-enqueue') return false;
    return unknownBinding
      ? decoded.data.outcome === 'deletion_binding_changed'
      : decoded.data.outcome === 'delete_not_attempted' &&
          decoded.data.targetProvenance === 'observed_after_caller_enqueue';
  });
  expect(matches).toHaveLength(1);
  const retained = matches[0]!;
  expect(retained.user_id).toBe(unknownBinding ? participantId : creatingUser);
  expect(GooglePushAckReceiptCodec.parse(retained.details!)).toMatchObject({
    outcome: unknownBinding ? 'deletion_binding_changed' : 'delete_not_attempted',
    requiresReconciliation: true,
    connectionGeneration: 0,
    calendarId:
      unknownBinding || scenario === 'owner_default_binding'
        ? 'primary'
        : ownerCreate
          ? 'original-owner-calendar'
          : 'original-participant-calendar',
    ...(unknownBinding
      ? { originalConnectionGeneration: 0 }
      : { targetProvenance: 'observed_after_caller_enqueue', originalGoogleEventId: null }),
  });
  return retained;
}
