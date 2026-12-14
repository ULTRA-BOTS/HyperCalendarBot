// src/services/google/push-scheduler.ts

import type { Queue } from 'bullmq';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { ParticipantRepository } from '../../database/repositories/participant.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import type { CalendarEvent } from '../../database/types.ts';
import { syncLogger } from '../../utils/logger.ts';
import type { GoogleSyncJobData } from './sync-queue.ts';

type PushAction = 'create' | 'update' | 'delete';
type PushJobInput = Pick<GoogleSyncJobData, 'userId' | 'googleEventId' | 'calendarId'> & {
  type: 'push-event' | 'push-participant-event';
  eventId: number;
  action: PushAction;
};

/**
 * Captured identity, including an unknown external target, survives intervening awaits.
 * A partial delete target is retained for reconciliation, never completed from a later mapping.
 */
export interface GooglePushScheduleOptions {
  connectionGeneration: number;
  googleEventId?: string;
  calendarId?: string;
}

/** New producers capture identity synchronously with their target, before UI/notification awaits. */
export function captureGooglePushJob(
  syncRepo: Pick<GoogleSyncRepository, 'getConnectionGeneration'>,
  target: PushJobInput,
): (PushJobInput & { connectionGeneration: number }) | null {
  const connectionGeneration = syncRepo.getConnectionGeneration(target.userId);
  return connectionGeneration === null ? null : { ...target, connectionGeneration };
}

type ScheduledPush = {
  job: PushJobInput & { connectionGeneration: number };
  prepareLocalState: boolean;
};

/** A saved target may need reconciliation; an unsent stale create/update has no external effect. */
function prepareScheduledPush(
  syncRepo: GoogleSyncRepository,
  target: PushJobInput,
  opts: GooglePushScheduleOptions | undefined,
): ScheduledPush | null {
  const job = opts ? { ...target, ...opts } : captureGooglePushJob(syncRepo, target);
  if (!job) return null;
  // DELETE is an obligation even when delivery is currently ineligible. Its original target
  // (including absence) was captured synchronously by the caller or this producer.
  if (job.action === 'delete') return { job, prepareLocalState: false };
  if (job.connectionGeneration !== syncRepo.getConnectionGeneration(target.userId)) {
    return job.googleEventId ? { job, prepareLocalState: false } : null;
  }
  if (job.googleEventId) return { job, prepareLocalState: false };
  return syncRepo.getSyncState(target.userId)?.status === 'active' ? { job, prepareLocalState: true } : null;
}

export function createPushScheduler(
  syncRepo: GoogleSyncRepository,
  eventRepo: EventRepository,
  queue: Queue<GoogleSyncJobData>,
) {
  return async function schedulePush(
    userId: number,
    eventId: number,
    action: PushAction,
    opts?: GooglePushScheduleOptions,
  ): Promise<void> {
    const target: PushJobInput = { type: 'push-event', userId, eventId, action };
    if (action === 'delete' && opts === undefined) {
      const event = eventRepo.findByIdIncludingSoftDeleted(eventId, userId);
      if (event?.google_event_id) {
        target.googleEventId = event.google_event_id;
        target.calendarId = event.google_calendar_id ?? undefined;
      }
    }
    const prepared = prepareScheduledPush(syncRepo, target, opts);
    if (!prepared) return;
    const { job } = prepared;
    if (!prepared.prepareLocalState) {
      await queue.add(job.type, job);
      return;
    }

    if (action !== 'delete') {
      const event = eventRepo.findById(eventId, userId);
      // Group master rows are synchronized through participant copies, never an owner copy.
      if (!event || event.owner_type === 'group') return;
      if (action === 'update' && !event.google_event_id) job.action = 'create';
    }

    eventRepo.updateSyncFields(eventId, { sync_status: 'pending_push' });
    await queue.add(job.type, job);
  };
}

export function createParticipantPushScheduler(
  syncRepo: GoogleSyncRepository,
  participantSyncRepo: ParticipantGoogleSyncRepository,
  queue: Queue<GoogleSyncJobData>,
) {
  return async function scheduleParticipantPush(
    participantUserId: number,
    eventId: number,
    action: PushAction,
    opts?: GooglePushScheduleOptions,
  ): Promise<void> {
    const target: PushJobInput = { type: 'push-participant-event', userId: participantUserId, eventId, action };
    if (action === 'delete' && opts === undefined) {
      const copy = participantSyncRepo.getByUserAndEvent(participantUserId, eventId);
      if (copy?.google_event_id) {
        target.googleEventId = copy.google_event_id;
        target.calendarId = copy.google_calendar_id;
      }
    }
    const prepared = prepareScheduledPush(syncRepo, target, opts);
    if (!prepared) return;
    const { job } = prepared;
    if (!prepared.prepareLocalState) {
      await queue.add(job.type, job);
      return;
    }

    if (action === 'create') {
      participantSyncRepo.upsert(participantUserId, eventId, { sync_status: 'pending_push' });
    } else if (action === 'update') {
      const existing = participantSyncRepo.getByUserAndEvent(participantUserId, eventId);
      if (existing) participantSyncRepo.updateSyncFields(participantUserId, eventId, { sync_status: 'pending_push' });
      else participantSyncRepo.upsert(participantUserId, eventId, { sync_status: 'pending_push' });
    }
    await queue.add(job.type, job);
  };
}

/** Queues an update push of an event's Google Calendar copy in one user's calendar. */
type ScheduleCopyUpdate = (userId: number, eventId: number, action: 'update') => Promise<void>;

/**
 * Re-push every Google Calendar copy of an event that changed outside an edit (a place confirmed
 * after the event was pushed): the owner's copy of a personal event (a group event lives only in
 * its members' calendars) and each participant copy already made for it, except those of
 * participants who declined. Each push goes through the normal scheduler, which skips users
 * without active sync.
 */
export function createEventCopiesPushScheduler(
  schedulePush: ScheduleCopyUpdate,
  scheduleParticipantPush: ScheduleCopyUpdate,
  participantSyncRepo: ParticipantGoogleSyncRepository,
  participantRepo: ParticipantRepository,
) {
  return async function pushEventCopies(event: Pick<CalendarEvent, 'id' | 'user_id' | 'owner_type'>): Promise<void> {
    // A decline queues the removal of that copy, and its sync row stays until the job runs: an update
    // queued after it would find no row and insert the event back into the declined calendar
    const declined = new Set(
      participantRepo
        .getByEvent(event.id)
        .filter((p) => p.status === 'declined')
        .map((p) => p.user_id),
    );
    const participantIds = participantSyncRepo
      .getSyncedByEvent(event.id)
      .map((copy) => copy.user_id)
      .filter((userId) => !declined.has(userId));
    const results = await Promise.allSettled([
      ...(event.owner_type === 'group' ? [] : [schedulePush(event.user_id, event.id, 'update')]),
      ...participantIds.map((userId) => scheduleParticipantPush(userId, event.id, 'update')),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        syncLogger.error({ err: result.reason, eventId: event.id }, 'Failed to schedule a Google copy push');
      }
    }
  };
}
