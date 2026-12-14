import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { type Lang, t } from '../../config/constants.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import { GooglePushRepository, type GooglePushSnapshot } from '../../database/repositories/google-push.repository.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import type { CalendarEvent, SyncStatus } from '../../database/types.ts';
import { jsonCodec } from '../../utils/json-codec.ts';
import { syncLogger } from '../../utils/logger.ts';
import { localToGoogle } from './event-mapper.ts';
import { isUnsettledPush } from './google-copy-policy.ts';
import type { GoogleSyncJobData } from './sync-queue.ts';
import type { GooglePushDisposition } from './sync-service.ts';

export const PushPayloadSchema = z.object({
  type: z.enum(['push-event', 'push-participant-event']),
  userId: z.number().int().positive(),
  eventId: z.number().int().positive(),
  action: z.enum(['create', 'update', 'delete']),
  calendarId: z.string().min(1).optional(),
  googleEventId: z.string().min(1).optional(),
  connectionGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

const PushVersionSchema = z.object({
  revision: z.number().int().nonnegative(),
  bindingGeneration: z.number().int().nonnegative(),
  connectionGeneration: z.number().int().nonnegative(),
});
type PushVersion = z.infer<typeof PushVersionSchema>;

const ObservedDeleteTargetSchema = z.object({
  provenance: z.literal('unproven_current_binding'),
  googleEventId: z.string().min(1),
  calendarId: z.string().min(1).nullable(),
});

export const PushFailureReceiptCodec = jsonCodec(
  z.object({
    kind: z.literal('push_failed'),
    version: z.literal(1),
    jobId: z.string(),
    attempts: z.number().int().positive(),
    code: z.number().optional(),
    payload: PushPayloadSchema,
    fingerprint: z.string(),
    localVersion: PushVersionSchema.nullable().optional(),
    superseded: z.boolean(),
    deleteTargetProvenance: z.enum(['captured_payload', 'unproven']).optional(),
    observedTarget: ObservedDeleteTargetSchema.optional(),
    /** Local supersession never proves that an external delete completed. */
    requiresReconciliation: z.boolean().optional(),
    resolvedAt: z.string().optional(),
  }),
);
export type PushFailureReceipt = z.infer<typeof PushFailureReceiptCodec>;

export interface PushAttempt {
  payload: z.infer<typeof PushPayloadSchema>;
  fingerprint: string;
  deleteTargetProvenance?: 'captured_payload' | 'unproven';
  observedTarget?: z.infer<typeof ObservedDeleteTargetSchema>;
  /** null means the attempted owner row was absent; undefined decodes old receipts/participant attempts. */
  localVersion?: PushVersion | null;
  status: SyncStatus | null;
  eventExists: boolean;
  failureLogId?: number;
}

interface PushFailureDeps {
  db: Database;
  eventRepo: EventRepository;
  syncRepo: GoogleSyncRepository;
  participantSyncRepo?: ParticipantGoogleSyncRepository;
  sendMessage: (userId: number, text: string) => Promise<void>;
  getUserLang?: (userId: number) => Lang;
}

type PushLink = Pick<CalendarEvent, 'google_event_id' | 'google_calendar_id' | 'google_etag' | 'sync_status'>;
type PushPayload = z.infer<typeof PushPayloadSchema>;

function pushErrorCode(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
    ? error.code
    : undefined;
}

function pushTarget(payload: PushPayload, link: PushLink | null | undefined): PushPayload {
  const deleting = payload.action === 'delete';
  const googleId = deleting ? payload.googleEventId : (link?.google_event_id ?? payload.googleEventId);
  const calendarId = deleting ? payload.calendarId : (link?.google_calendar_id ?? payload.calendarId ?? 'primary');
  // Canonical field order matters: a receipt is parsed through Zod before being captured again.
  return {
    type: payload.type,
    userId: payload.userId,
    eventId: payload.eventId,
    action: payload.action,
    calendarId,
    googleEventId: googleId || undefined,
    connectionGeneration: payload.connectionGeneration,
  };
}

function deleteTargetEvidence(
  payload: PushPayload,
  link: PushLink | null | undefined,
): Pick<PushAttempt, 'deleteTargetProvenance' | 'observedTarget'> {
  if (payload.action !== 'delete') return {};
  return {
    deleteTargetProvenance: payload.googleEventId && payload.calendarId ? 'captured_payload' : 'unproven',
    ...(link?.google_event_id
      ? {
          observedTarget: {
            provenance: 'unproven_current_binding',
            googleEventId: link.google_event_id,
            calendarId: link.google_calendar_id ?? null,
          },
        }
      : {}),
  };
}

function targetFingerprint(
  payload: PushPayload,
  event: Parameters<typeof localToGoogle>[0] | null,
  link: PushLink | null | undefined,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        payload,
        event: event ? localToGoogle(event) : null,
        // Link identity and acknowledgement are part of the snapshot, not the second-precision updated_at.
        link: {
          id: link?.google_event_id ?? null,
          calendarId: link?.google_calendar_id ?? null,
          etag: link?.google_etag ?? null,
        },
      }),
    )
    .digest('hex');
}

function sameVersion(expected: PushVersion | null | undefined, actual: PushVersion | null | undefined): boolean {
  // Optional decoding preserves old receipts. A new absent owner is explicitly null, never "legacy".
  if (expected === undefined) return true;
  if (expected === null) return actual === null;
  return Boolean(
    actual &&
      actual.revision === expected.revision &&
      actual.bindingGeneration === expected.bindingGeneration &&
      actual.connectionGeneration === expected.connectionGeneration,
  );
}

/** A repair of an old receipt must never replace a newer target. */
export class StalePushRetryError extends UnrecoverableError {}

/**
 * A receipt retains the planned calendar before Google returns an ID. A repair without
 * an external target is a wake-up of that same current binding, proved by its fingerprint.
 * Do not rewrite the receipt or turn an incomplete delete into a current-target request.
 */
export function googlePushRepairJob(
  receipt: PushFailureReceipt,
  receiptId: number,
): PushPayload & { failureLogId: number } {
  const data = { ...receipt.payload, failureLogId: receiptId };
  if (data.googleEventId === undefined) {
    if (data.action === 'delete') {
      throw new StalePushRetryError('The failed delete has no external identity; reconciliation is required');
    }
    delete data.calendarId;
  } else if (data.calendarId === undefined) {
    throw new StalePushRetryError('The failed push has no complete external target; reconciliation is required');
  }
  return data;
}

/** The failed job stays bounded; its unresolved target also survives Redis job retention in SQLite. */
export class GooglePushFailures {
  private pushes: GooglePushRepository;

  constructor(private deps: PushFailureDeps) {
    this.pushes = new GooglePushRepository(deps.db);
  }

  capture(data: GoogleSyncJobData): PushAttempt | null {
    const parsed = PushPayloadSchema.safeParse(data);
    if (!parsed.success) return null;
    const payload = {
      ...parsed.data,
      connectionGeneration:
        parsed.data.connectionGeneration ?? this.deps.syncRepo.getConnectionGeneration(data.userId) ?? undefined,
    };
    const owner = payload.type === 'push-event';
    const ownerEvent = owner ? this.pushes.getSnapshot(payload.eventId, payload.userId) : null;
    const event = owner ? ownerEvent : this.deps.eventRepo.findByIdUnfiltered(payload.eventId);
    const copy = owner ? null : this.deps.participantSyncRepo?.getByUserAndEvent(payload.userId, payload.eventId);
    const link = owner ? ownerEvent : copy;
    const target = pushTarget(payload, link);
    return {
      payload: target,
      fingerprint: targetFingerprint(target, event, link),
      ...deleteTargetEvidence(payload, link),
      localVersion: owner ? this.ownerVersion(ownerEvent) : undefined,
      status: link?.sync_status ?? null,
      eventExists: owner ? !!ownerEvent && !ownerEvent.is_deleted && !ownerEvent.is_cancelled : !!event,
      failureLogId: data.failureLogId,
    };
  }

  private ownerVersion(event: GooglePushSnapshot | null): PushVersion | null {
    return event
      ? {
          revision: event.google_push_revision,
          bindingGeneration: event.google_binding_generation,
          connectionGeneration: event.google_connection_generation,
        }
      : null;
  }

  /** Preserve an operation whose original account cannot safely be used. Never enrich its target from a new account. */
  retainForReconciliation(
    data: GoogleSyncJobData,
    jobId: string | undefined,
    reason:
      | 'legacy_connection_unknown'
      | 'invalid_connection_generation'
      | 'target_binding_unknown'
      | 'connection_changed'
      | 'connection_unavailable',
    attemptPhase: 'not_started' | 'unknown' | 'returned_on_previous_connection',
    attempt?: PushAttempt | null,
    returnedDisposition?: GooglePushDisposition,
  ): void {
    const parsed = PushPayloadSchema.safeParse(data);
    if (!parsed.success || !jobId) return;
    // The same Redis id can be reused, and one attempt can later supply stronger evidence.
    // Only an identical observation may coalesce; target, revision, phase and outcome all matter.
    const details = JSON.stringify({
      kind: 'google_push_reconciliation',
      version: 1,
      jobId,
      reason,
      attemptPhase,
      // This observation describes one attempt, not the history of the operation.
      // A prior request may have applied and lost its response, even when this retry never started.
      requiresReconciliation: true,
      ...(returnedDisposition !== undefined ? { returnedDisposition } : {}),
      payload: parsed.data,
      ...(attempt ? { attemptedTarget: attempt.payload, localVersion: attempt.localVersion } : {}),
      ...(attempt?.observedTarget ? { observedTarget: attempt.observedTarget } : {}),
    });
    this.deps.db
      .transaction(() => {
        if (this.deps.syncRepo.findPushReconciliation(parsed.data.userId, jobId, details)) return;
        this.deps.syncRepo.logSync({
          user_id: parsed.data.userId,
          event_id: parsed.data.eventId,
          google_event_id:
            attempt?.payload.googleEventId ?? parsed.data.googleEventId ?? attempt?.observedTarget?.googleEventId,
          direction: 'push',
          action: parsed.data.action,
          details,
        });
      })
      .immediate();
  }

  /** Called after auth and immediately before the integration reads the same row. */
  begin(data: GoogleSyncJobData): PushAttempt | null {
    const attempt = this.capture(data);
    if (data.failureLogId === undefined && attempt?.status !== 'push_failed') return attempt;
    return this.deps.db
      .transaction(() => {
        const current = this.capture(data);
        if (data.failureLogId !== undefined) this.assertRetryCurrent(data.failureLogId, current);
        if (current?.status === 'push_failed' && current.payload.action !== 'delete') {
          this.setStatus(current, 'pending_push');
          current.status = 'pending_push';
        }
        return current;
      })
      .immediate();
  }

  assertRetryCurrent(receiptId: number, attempt: PushAttempt | null): PushFailureReceipt {
    const row = this.deps.syncRepo.getLogById(receiptId);
    const parsed = PushFailureReceiptCodec.safeParse(row?.details);
    if (parsed.success && parsed.data.payload.connectionGeneration === undefined) {
      throw new StalePushRetryError(
        'Legacy Google push failure has no proven original connection; reconciliation required',
      );
    }
    if (
      parsed.success &&
      parsed.data.payload.connectionGeneration !==
        this.deps.syncRepo.getConnectionGeneration(parsed.data.payload.userId)
    ) {
      throw new StalePushRetryError('The original Google connection is no longer current; reconciliation required');
    }
    if (
      parsed.success &&
      parsed.data.payload.action === 'delete' &&
      (parsed.data.deleteTargetProvenance !== 'captured_payload' ||
        !parsed.data.payload.googleEventId ||
        !parsed.data.payload.calendarId)
    ) {
      throw new StalePushRetryError('The failed delete has no proven original target; reconciliation is required');
    }
    if (
      !parsed.success ||
      parsed.data.superseded ||
      parsed.data.resolvedAt ||
      !attempt ||
      parsed.data.fingerprint !== attempt.fingerprint ||
      !sameVersion(parsed.data.localVersion, attempt.localVersion)
    ) {
      throw new StalePushRetryError(
        'Google push failure is resolved, superseded, or does not match the current target',
      );
    }
    return parsed.data;
  }

  private setStatus(attempt: PushAttempt, status: SyncStatus): void {
    const { payload } = attempt;
    if (payload.type === 'push-event') this.deps.eventRepo.updateSyncFields(payload.eventId, { sync_status: status });
    else this.deps.participantSyncRepo?.updateSyncFields(payload.userId, payload.eventId, { sync_status: status });
  }

  async record(
    attempt: PushAttempt | null,
    jobId: string | undefined,
    attempts: number,
    error: unknown,
  ): Promise<void> {
    if (!attempt || !jobId) return;
    const { payload } = attempt;
    const notice = this.deps.db
      .transaction(() => {
        const current = this.capture(payload);
        const applicable =
          payload.connectionGeneration !== undefined &&
          this.deps.syncRepo.getConnectionGeneration(payload.userId) === payload.connectionGeneration &&
          current?.fingerprint === attempt.fingerprint &&
          sameVersion(attempt.localVersion, current?.localVersion) &&
          (payload.action === 'delete' ||
            (current.eventExists && (current.status === null || isUnsettledPush(current.status))));
        if (applicable && payload.action !== 'delete') this.setStatus(attempt, 'push_failed');
        // Manual attempts keep one unresolved receipt and one notice, but must re-enter the terminal state.
        if (attempt.failureLogId !== undefined || this.deps.syncRepo.findUnresolvedPushFailure(payload.userId, jobId))
          return false;
        const code = pushErrorCode(error);
        const receipt: PushFailureReceipt = {
          kind: 'push_failed',
          version: 1,
          jobId,
          attempts,
          code,
          payload,
          fingerprint: attempt.fingerprint,
          localVersion: attempt.localVersion,
          superseded: !applicable,
          deleteTargetProvenance: attempt.deleteTargetProvenance,
          observedTarget: attempt.observedTarget,
          ...(payload.action === 'delete' ? { requiresReconciliation: true } : {}),
        };
        this.deps.syncRepo.logSync({
          user_id: payload.userId,
          event_id: payload.eventId,
          google_event_id: payload.googleEventId ?? attempt.observedTarget?.googleEventId,
          direction: 'push',
          action: payload.action,
          details: JSON.stringify(receipt),
        });
        return applicable;
      })
      .immediate();
    if (!notice) return;
    const lang = this.deps.getUserLang?.(payload.userId) ?? 'en';
    await this.deps.sendMessage(payload.userId, t(lang).gcal_push_failed).catch((err) => {
      syncLogger.error({ err, jobId }, 'Failed to deliver terminal Google push notice');
    });
  }

  complete(data: GoogleSyncJobData): void {
    if (data.failureLogId !== undefined) this.deps.syncRepo.resolvePushFailure(data.failureLogId);
  }
}
