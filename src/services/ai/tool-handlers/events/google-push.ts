// Execution of captured Google fan-outs, shared by event updates and deletions.
import { logger } from '../../../../utils/logger.ts';
import type { EventDeletionContext } from '../../../event/event-change-notifier.ts';
import type { AgentContext } from '../../types.ts';

export type ParticipantPush = NonNullable<NonNullable<AgentContext['google']>['scheduleParticipantPush']>;

export interface CapturedGooglePush {
  userId: number;
  kind: 'owner' | 'participant' | 'group';
  push: () => Promise<void>;
}

/** Invoke all prepared operations before awaiting their independent results. */
export async function executeCapturedGooglePushes(
  targets: CapturedGooglePush[],
  eventId: number,
  failureMessage: string,
  userIdKey: 'participantUserId' | 'userId' = 'userId',
): Promise<void> {
  const results = await Promise.allSettled(targets.map((target) => target.push()));
  for (const [index, result] of results.entries()) {
    if (result.status !== 'rejected') continue;
    const target = targets[index]!;
    logger.error({ err: result.reason, eventId, [userIdKey]: target.userId, targetKind: target.kind }, failureMessage);
  }
}

/**
 * Concurrency note: SQLite ops inside scheduleParticipantPush are sync (bun:sqlite), so only the
 * Redis queue.add runs in parallel — bounded by realistic group sizes (<100 members). A failed push
 * is logged, never thrown: the event change itself already went through.
 */
export async function pushEventToUsers(
  push: ParticipantPush,
  userIds: number[],
  eventId: number,
  action: 'update' | 'delete',
  failureMessage: string,
  userIdKey: 'participantUserId' | 'userId',
): Promise<void> {
  await executeCapturedGooglePushes(
    userIds.map((userId) => ({ userId, kind: 'participant', push: () => push(userId, eventId, action) })),
    eventId,
    failureMessage,
    userIdKey,
  );
}

/** The original operation snapshot owns these targets; a later current mapping is not an input. */
export async function pushCapturedParticipantDeletes(
  push: ParticipantPush,
  context: EventDeletionContext,
): Promise<void> {
  const targets: CapturedGooglePush[] = [];
  for (const [userId, job] of context.participantPushes) {
    if (!job) continue;
    targets.push({
      userId,
      kind: 'participant',
      push: () =>
        push(userId, context.eventId, 'delete', {
          connectionGeneration: job.connectionGeneration,
          googleEventId: job.googleEventId,
          calendarId: job.calendarId,
        }),
    });
  }
  await executeCapturedGooglePushes(
    targets,
    context.eventId,
    'scheduleParticipantPush delete failed',
    'participantUserId',
  );
}
