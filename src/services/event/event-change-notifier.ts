import type { Queue } from 'bullmq';
import { type Lang, t } from '../../config/constants.ts';
import type { EditProposalRepository } from '../../database/repositories/edit-proposal.repository.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { GooglePushBinding, GooglePushRepository } from '../../database/repositories/google-push.repository.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { InvitationRepository } from '../../database/repositories/invitation.repository.ts';
import type { ParticipantRepository } from '../../database/repositories/participant.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import type { CalendarEvent, ParticipantGoogleSync } from '../../database/types.ts';
import { allDayCalendarDate, getDayRangeUtc } from '../../utils/date.ts';
import { logger } from '../../utils/logger.ts';
import type { FieldChange } from '../google/change-detection.ts';
import { formatChanges, getSharedChanges, hasTimeChange } from '../google/change-detection.ts';
import { captureGooglePushJob } from '../google/push-scheduler.ts';
import type { GoogleSyncJobData } from '../google/sync-queue.ts';
import type { ReminderMaterializer } from '../notification/materializer.ts';
import { expandRecurrence } from './recurrence.ts';

export type ChangeSource = 'bot' | 'google_sync' | 'proposal_accept';

export interface ChangeNotifierOptions {
  skipProposalExpiry?: boolean;
  excludeUserIds?: number[];
  source?: ChangeSource;
}

/** Scheduling responsibility only; neither queue acceptance nor external completion is implied. */
export interface GoogleDeleteDispatch {
  owner?: 'caller' | 'notifier';
  participants?: 'caller' | 'notifier';
}

/** Google targets captured at the initiating operation, before any asynchronous fan-out. */
export interface EventDeletionContext {
  readonly eventId: number;
  readonly ownerId: number;
  readonly copies: ReadonlyMap<number, ParticipantGoogleSync | null>;
  readonly ownerPush: ReturnType<typeof captureGooglePushJob>;
  readonly ownerBinding: GooglePushBinding | null;
  readonly participantPushes: ReadonlyMap<number, ReturnType<typeof captureGooglePushJob>>;
}

export interface EventChangeNotifierDeps {
  eventRepo: Pick<EventRepository, 'getExceptions'>;
  participantRepo: ParticipantRepository;
  editProposalRepo: EditProposalRepository;
  participantSyncRepo: ParticipantGoogleSyncRepository;
  invitationRepo: InvitationRepository;
  materializer: ReminderMaterializer;
  syncQueue: Queue<GoogleSyncJobData>;
  syncRepo: Pick<GoogleSyncRepository, 'getConnectionGeneration' | 'logSync'>;
  googlePushRepo: Pick<GooglePushRepository, 'getBinding'>;
  notifyUser: (userId: number, text: string) => Promise<void>;
  editMessage: (chatId: number, messageId: number, text: string) => Promise<void>;
  getUserLang: (userId: number) => Lang;
}

/** All-day storage permits floating UTC dates and local-midnight instants; include both forms of today. */
function reminderWindowStart(event: Pick<CalendarEvent, 'all_day' | 'timezone'>, now: number): string {
  if (!event.all_day) return new Date(now).toISOString();
  const localStart = getDayRangeUtc(new Date(now), event.timezone).start;
  const floatingStart = `${allDayCalendarDate(localStart, event.timezone)}T00:00:00.000Z`;
  return new Date(Math.min(Date.parse(localStart), Date.parse(floatingStart))).toISOString();
}

export class EventChangeNotifier {
  constructor(private deps: EventChangeNotifierDeps) {}

  async onEventChanged(params: {
    event: CalendarEvent;
    changes: FieldChange[];
    source: ChangeSource;
    skipProposalExpiry?: boolean;
    excludeUserIds?: number[];
  }): Promise<void> {
    const { event, changes, source, skipProposalExpiry, excludeUserIds } = params;
    if (event.owner_type !== 'user') return;

    if (
      source === 'google_sync' &&
      (hasTimeChange(changes) ||
        changes.some((change) => change.field === 'recurrence_rule' || change.field === 'timezone'))
    ) {
      this.rematerializeGoogleReminders(event);
    }

    const sharedChanges = getSharedChanges(changes);
    if (sharedChanges.length === 0) return;

    const participants = this.deps.participantRepo.getByEvent(event.id);
    const active = participants.filter(
      (p) => p.status !== 'declined' && p.user_id !== event.user_id && !excludeUserIds?.includes(p.user_id),
    );

    const ownerPush = captureGooglePushJob(this.deps.syncRepo, {
      type: 'push-event',
      userId: event.user_id,
      eventId: event.id,
      action: 'update',
    });
    const participantPushes = new Map(
      active.map((p) => [
        p.user_id,
        captureGooglePushJob(this.deps.syncRepo, {
          type: 'push-participant-event',
          userId: p.user_id,
          eventId: event.id,
          action: 'update',
        }),
      ]),
    );

    // Reserve existing copies before any await: their old content is not a baseline for a new proposal.
    this.markParticipantCopiesPending(event.id, active);

    if (!skipProposalExpiry) {
      await this.expirePendingProposals(event);
    }

    if (active.length === 0) return;

    for (const p of active) {
      const lang = this.deps.getUserLang(p.user_id);
      const text = t(lang).sync.eventChanged(event.title, formatChanges(sharedChanges, lang));
      await this.deps.notifyUser(p.user_id, text).catch((err) => {
        logger.error({ err, userId: p.user_id, eventId: event.id }, 'Failed to notify participant about event change');
      });

      const push = participantPushes.get(p.user_id);
      if (!push) continue;
      await this.deps.syncQueue.add(push.type, push).catch((err) => {
        logger.error({ err, userId: p.user_id, eventId: event.id }, 'Failed to enqueue participant GCal push');
      });
    }

    if (ownerPush && (source === 'bot' || source === 'proposal_accept')) {
      await this.deps.syncQueue.add(ownerPush.type, ownerPush).catch((err) => {
        logger.error({ err, eventId: event.id }, 'Failed to enqueue organizer GCal push');
      });
    }
  }

  private markParticipantCopiesPending(eventId: number, participants: ReadonlyArray<{ user_id: number }>): void {
    for (const participant of participants) {
      if (this.deps.participantSyncRepo.getByUserAndEvent(participant.user_id, eventId)) {
        this.deps.participantSyncRepo.updateSyncFields(participant.user_id, eventId, { sync_status: 'pending_push' });
      }
    }
  }

  /** Rebuild the changed series now; the rolling job later extends the same seven-day window. */
  private rematerializeGoogleReminders(event: CalendarEvent): void {
    const now = Date.now();
    const occurrences = event.recurrence_rule
      ? expandRecurrence(
          event,
          this.deps.eventRepo.getExceptions(event.id),
          reminderWindowStart(event, now),
          new Date(now + 7 * 86_400_000).toISOString(),
        )
      : null;
    this.deps.materializer.deleteForEvent(event.id);
    if (occurrences) {
      for (const occurrence of occurrences) {
        this.deps.materializer.materializeForOccurrence(
          event.id,
          occurrence.occurrence_start,
          event.user_id,
          event.reminder_overrides ?? null,
          event.all_day,
          event.timezone,
          occurrence.occurrence_end,
        );
      }
      return;
    }
    this.deps.materializer.materialize(
      {
        id: event.id,
        start_at: event.start_at,
        reminder_overrides: event.reminder_overrides ?? null,
        all_day: event.all_day,
        user_timezone: event.timezone,
      },
      event.user_id,
    );
  }

  captureDeletionContext(event: CalendarEvent): EventDeletionContext {
    const active = this.deps.participantRepo
      .getByEvent(event.id)
      .filter((p) => p.status !== 'declined' && p.user_id !== event.user_id);
    // Read before the first await: the event delete removes these rows in the same tick,
    // and the queued delete job must still know which Google copy to remove.
    const copies = new Map(
      active.map((p) => [p.user_id, this.deps.participantSyncRepo.getByUserAndEvent(p.user_id, event.id)]),
    );
    const ownerPush = captureGooglePushJob(this.deps.syncRepo, {
      type: 'push-event',
      userId: event.user_id,
      eventId: event.id,
      action: 'delete',
      ...(event.google_event_id
        ? { googleEventId: event.google_event_id, calendarId: event.google_calendar_id ?? undefined }
        : {}),
    });
    const participantPushes = new Map(
      active.map((p) => {
        const copy = copies.get(p.user_id);
        return [
          p.user_id,
          captureGooglePushJob(this.deps.syncRepo, {
            type: 'push-participant-event',
            userId: p.user_id,
            eventId: event.id,
            action: 'delete',
            ...(copy?.google_event_id
              ? { googleEventId: copy.google_event_id, calendarId: copy.google_calendar_id }
              : {}),
          }),
        ];
      }),
    );
    // A null job means no original connection. A job without an external ID still
    // retains its generation; a late create is unresolved until its receipt is reconciled.
    const ownerBinding = this.deps.googlePushRepo.getBinding(event.id, event.user_id);
    return { eventId: event.id, ownerId: event.user_id, copies, ownerPush, ownerBinding, participantPushes };
  }

  /**
   * Called synchronously immediately before deletion/cascade. An in-flight create can have
   * returned while the caller awaited enqueue; learn its ID only within the original binding.
   * Never mutate the context or jobs already queued by the initiating caller.
   */
  refreshDeletionContext(
    event: CalendarEvent,
    original: EventDeletionContext,
    dispatch: GoogleDeleteDispatch = {},
  ): EventDeletionContext {
    if (original.eventId !== event.id || original.ownerId !== event.user_id) {
      throw new Error('Deletion context belongs to a different event or owner');
    }
    const { copies, participantPushes } = this.refreshParticipantDeletionTargets(event, original);
    const ownerPush = this.refreshOwnerDeletionTarget(event, original);
    const refreshed = { ...original, copies, participantPushes, ownerPush };
    this.retainTargetsLearnedAfterCallerEnqueue(original, refreshed, dispatch);
    return refreshed;
  }

  private refreshParticipantDeletionTargets(event: CalendarEvent, original: EventDeletionContext) {
    const copies = new Map(original.copies);
    const participantPushes = new Map(original.participantPushes);
    for (const current of this.deps.participantSyncRepo.getSyncedByEvent(event.id)) {
      if (!current.google_event_id) continue;
      const before = original.copies.get(current.user_id);
      const push = original.participantPushes.get(current.user_id);
      const generation = this.deps.syncRepo.getConnectionGeneration(current.user_id);
      if (
        push &&
        generation === push.connectionGeneration &&
        push.googleEventId === current.google_event_id &&
        push.calendarId === current.google_calendar_id
      )
        continue;
      if (
        push &&
        generation === push.connectionGeneration &&
        !push.googleEventId &&
        before &&
        !before.google_event_id &&
        before.id === current.id &&
        before.google_calendar_id === current.google_calendar_id
      ) {
        // Mapping IDs are AUTOINCREMENT (migration 051); a replacement row cannot reuse this identity.
        copies.set(current.user_id, current);
        participantPushes.set(current.user_id, {
          ...push,
          googleEventId: current.google_event_id,
          calendarId: current.google_calendar_id,
        });
      } else {
        this.retainChangedDeletionTarget(
          event.id,
          current.user_id,
          current.google_event_id,
          current.google_calendar_id,
          generation,
          push?.connectionGeneration ?? null,
          'participant',
        );
      }
    }
    return { copies, participantPushes };
  }

  private refreshOwnerDeletionTarget(event: CalendarEvent, original: EventDeletionContext) {
    let ownerPush = original.ownerPush;
    const current = this.deps.googlePushRepo.getBinding(event.id, event.user_id);
    const before = original.ownerBinding;
    if (current?.google_event_id) {
      const sameSavedTarget =
        ownerPush?.connectionGeneration === current.google_connection_generation &&
        ownerPush?.googleEventId === current.google_event_id &&
        ownerPush?.calendarId === (current.google_calendar_id ?? undefined);
      if (!sameSavedTarget && ownerPush && this.isFirstOwnerCreateAcknowledgement(before, current, ownerPush)) {
        // The only binding change is the first null -> ID acknowledgement (migration 072).
        ownerPush = {
          ...ownerPush,
          googleEventId: current.google_event_id,
          calendarId: current.google_calendar_id ?? undefined,
        };
      } else if (!sameSavedTarget) {
        this.retainChangedDeletionTarget(
          event.id,
          event.user_id,
          current.google_event_id,
          current.google_calendar_id,
          current.google_connection_generation,
          ownerPush?.connectionGeneration ?? null,
          'owner',
        );
      }
    }
    return ownerPush;
  }

  private isFirstOwnerCreateAcknowledgement(
    before: GooglePushBinding | null,
    current: GooglePushBinding,
    push: NonNullable<EventDeletionContext['ownerPush']>,
  ): boolean {
    return (
      !push.googleEventId &&
      !!before &&
      !before.google_event_id &&
      before.id === current.id &&
      before.user_id === current.user_id &&
      before.google_connection_generation === current.google_connection_generation &&
      push.connectionGeneration === current.google_connection_generation &&
      (before.google_calendar_id ?? 'primary') === current.google_calendar_id &&
      current.google_binding_generation === before.google_binding_generation + 1
    );
  }

  private retainChangedDeletionTarget(
    eventId: number,
    userId: number,
    googleEventId: string,
    calendarId: string | null,
    connectionGeneration: number | null,
    originalConnectionGeneration: number | null,
    targetKind: 'owner' | 'participant',
  ): void {
    // The cascade is about to erase this link. Preserve the observed target without authorizing
    // an old delete to use a new binding or claiming that its external cleanup happened.
    this.deps.syncRepo.logSync({
      user_id: userId,
      event_id: eventId,
      google_event_id: googleEventId,
      direction: 'push',
      action: 'delete',
      details: JSON.stringify({
        kind: 'google_push_ack',
        version: 1,
        outcome: 'deletion_binding_changed',
        requiresReconciliation: true,
        targetKind,
        calendarId,
        connectionGeneration,
        originalConnectionGeneration,
      }),
    });
  }

  private retainTargetsLearnedAfterCallerEnqueue(
    original: EventDeletionContext,
    refreshed: EventDeletionContext,
    dispatch: GoogleDeleteDispatch,
  ): void {
    if (dispatch.owner === 'caller') {
      this.retainLearnedDeletionTarget(original.ownerPush, refreshed.ownerPush, 'owner');
    }
    if (dispatch.participants !== 'caller') return;
    for (const [userId, target] of refreshed.participantPushes) {
      this.retainLearnedDeletionTarget(original.participantPushes.get(userId), target, 'participant');
    }
  }

  private retainLearnedDeletionTarget(
    original: EventDeletionContext['ownerPush'] | undefined,
    learned: EventDeletionContext['ownerPush'],
    targetKind: 'owner' | 'participant',
  ): void {
    if (!learned?.googleEventId || learned === original) return;
    // The original job is immutable and has already been enqueued. Keep this later
    // binding observation as reconciliation evidence; it is not an acknowledgement receipt
    // and does not add a second delete or authorize manual replay.
    this.deps.syncRepo.logSync({
      user_id: learned.userId,
      event_id: learned.eventId,
      google_event_id: learned.googleEventId,
      direction: 'push',
      action: 'delete',
      details: JSON.stringify({
        kind: 'google_push_ack',
        version: 1,
        outcome: 'delete_not_attempted',
        requiresReconciliation: true,
        targetKind,
        connectionGeneration: learned.connectionGeneration,
        calendarId: learned.calendarId ?? null,
        originalGoogleEventId: original?.googleEventId ?? null,
        originalCalendarId: original?.calendarId ?? null,
        targetProvenance: 'observed_after_caller_enqueue',
      }),
    });
  }

  /**
   * `notifyParticipants: false` keeps every side effect of the delete (invitation cards, the
   * participants' Google copies, the sync rows) but sends no new message to the participants: a
   * deletion read from Google that is over, or of unknown age, is not news to them.
   *
   * `committed` gates every side effect: the participants and open invitations are read at once (the
   * delete removes them in the same tick), but nothing is edited, sent or queued until it resolves, and
   * a rejection abandons the delete. A caller whose own database write may still fail passes the
   * promise of that write, so a failed write is never announced and a retry cannot announce it twice.
   */
  async onEventDeleted(params: {
    event: CalendarEvent;
    source: ChangeSource;
    notifyParticipants?: boolean;
    committed?: Promise<void>;
    deletionContext?: EventDeletionContext;
    googleDeleteDispatch?: GoogleDeleteDispatch;
  }): Promise<void> {
    const { event, source, notifyParticipants = true, committed, googleDeleteDispatch } = params;
    if (event.owner_type !== 'user') return;

    const participants = this.deps.participantRepo.getByEvent(event.id);
    const active = participants.filter((p) => p.status !== 'declined' && p.user_id !== event.user_id);
    const context = params.deletionContext ?? this.captureDeletionContext(event);
    if (context.eventId !== event.id || context.ownerId !== event.user_id) {
      throw new Error('Deletion context belongs to a different event or owner');
    }
    const { ownerPush, participantPushes } = context;
    // Read before the first await: EventService.deleteEvent does not await this method and cancels the
    // invitations right after it returns, so later reads would no longer see which ones were open.
    const openCards = this.captureOpenInvitationCards(event.id);

    await committed;
    await this.expirePendingProposals(event);

    // Editing without a keyboard removes the RSVP buttons, which could no longer be answered.
    for (const card of openCards) {
      const lang = this.deps.getUserLang(card.langUserId);
      await this.deps
        .editMessage(card.chatId, card.messageId, t(lang).sync.eventCancelled(event.title))
        .catch((err) => {
          logger.error({ err, invitationId: card.id, eventId: event.id }, 'Failed to edit invitation card on delete');
        });
    }

    for (const p of active) {
      if (notifyParticipants) {
        const lang = this.deps.getUserLang(p.user_id);
        await this.deps.notifyUser(p.user_id, t(lang).sync.eventCancelled(event.title)).catch((err) => {
          logger.error(
            { err, userId: p.user_id, eventId: event.id },
            'Failed to notify participant about event delete',
          );
        });
      }
    }

    // Targets belong to the captured deletion, including mappings removed before this continuation.
    for (const [userId, push] of participantPushes) {
      if (!push || googleDeleteDispatch?.participants === 'caller') continue;
      await this.deps.syncQueue.add(push.type, push).catch((err) => {
        logger.error({ err, userId, eventId: event.id }, 'Failed to enqueue participant GCal delete');
      });
    }

    if (source === 'bot' && ownerPush && googleDeleteDispatch?.owner !== 'caller') {
      await this.deps.syncQueue.add(ownerPush.type, ownerPush).catch((err) => {
        logger.error({ err, eventId: event.id }, 'Failed to enqueue organizer GCal delete');
      });
    }

    this.deleteCapturedParticipantMappings(context);
  }

  private deleteCapturedParticipantMappings(context: EventDeletionContext): void {
    const { copies, participantPushes } = context;
    for (const [userId, copy] of copies) {
      const push = participantPushes.get(userId);
      if (copy && push) this.deps.participantSyncRepo.deleteIfCurrent(copy, push.connectionGeneration);
    }
  }

  private captureOpenInvitationCards(eventId: number) {
    return this.deps.invitationRepo
      .getByEvent(eventId)
      .flatMap(({ id, invitee_id, inviter_id, status, chat_id, message_id }) =>
        chat_id != null && message_id != null && (status === 'pending' || status === 'maybe' || status === 'accepted')
          ? // A group card (negative invitee_id: the chat) was written in the inviter's language.
            [{ id, langUserId: invitee_id < 0 ? inviter_id : invitee_id, chatId: chat_id, messageId: message_id }]
          : [],
      );
  }

  private async expirePendingProposals(event: CalendarEvent): Promise<void> {
    const pendingProposals = this.deps.editProposalRepo.getPendingForEvent(event.id);
    for (const proposal of pendingProposals) {
      this.deps.editProposalRepo.updateStatus(proposal.id, 'expired');
      const lang = this.deps.getUserLang(proposal.proposer_id);
      await this.deps.notifyUser(proposal.proposer_id, t(lang).sync.proposalExpired(event.title)).catch((err) => {
        logger.error({ err, proposalId: proposal.id }, 'Failed to notify proposer about expiry');
      });
      if (proposal.organizer_chat_id && proposal.organizer_message_id) {
        const orgLang = this.deps.getUserLang(event.user_id);
        await this.deps
          .editMessage(
            proposal.organizer_chat_id,
            proposal.organizer_message_id,
            t(orgLang).sync.proposalExpiredOrganizer(event.title),
          )
          .catch((err) => {
            logger.error({ err, proposalId: proposal.id }, 'Failed to edit organizer message on expiry');
          });
      }
    }
  }
}
