// src/services/invite/conflict-service.ts

import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { UserRepository } from '../../database/repositories/user.repository.ts';
import type { EventOccurrence } from '../../database/types.ts';
import { DEFAULT_BLOCK_MS, expandTemplateForOverlap } from '../event/free-slots.ts';

export interface ConflictEvent {
  title: string | null;
  startAt: string;
  endAt: string;
}

export interface ConflictResult {
  userId: number;
  username: string | null;
  hasConflict: boolean;
  conflictingEvents: ConflictEvent[];
}

type EventRepoSubset = Pick<
  EventRepository,
  'findVisibleOverlapping' | 'getVisibleRecurringTemplates' | 'getExceptions' | 'isParticipant'
>;
type UserRepoSubset = Pick<UserRepository, 'findByTelegramId'>;

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

/** End of an event/occurrence; one without an end occupies the default 30-minute block. */
function occurrenceEnd(startAt: string, endAt: string | null): string {
  return endAt ?? new Date(Date.parse(startAt) + DEFAULT_BLOCK_MS).toISOString();
}

export class ConflictService {
  constructor(
    private eventRepo: EventRepoSubset,
    private userRepo: UserRepoSubset,
  ) {}

  checkConflicts(
    organizerId: number,
    inviteeIds: number[],
    eventStart: string,
    eventEnd: string,
    _timezone: string,
  ): ConflictResult[] {
    const startMs = new Date(eventStart).getTime();
    const endMs = new Date(eventEnd).getTime();
    const windowStart = new Date(startMs - TWO_HOURS_MS).toISOString();
    const windowEnd = new Date(endMs + TWO_HOURS_MS).toISOString();

    return inviteeIds.map((inviteeId) => {
      const user = this.userRepo.findByTelegramId(inviteeId);
      const oneOff: ConflictEvent[] = this.eventRepo
        .findVisibleOverlapping(inviteeId, windowStart, windowEnd, organizerId)
        .map((ev) => ({
          title: this.eventRepo.isParticipant(ev.id, organizerId) ? ev.title : null,
          startAt: ev.start_at,
          endAt: occurrenceEnd(ev.start_at, ev.end_at),
        }));
      const recurring = this.recurringConflicts(inviteeId, organizerId, windowStart, windowEnd);
      const conflictingEvents = [...oneOff, ...recurring].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));

      return {
        userId: inviteeId,
        username: user?.username ?? null,
        hasConflict: conflictingEvents.length > 0,
        conflictingEvents,
      };
    });
  }

  /** Occurrences of the invitee's recurring series (incl. moved, minus cancelled exceptions) inside the window. */
  private recurringConflicts(
    inviteeId: number,
    organizerId: number,
    windowStart: string,
    windowEnd: string,
  ): ConflictEvent[] {
    const windowStartMs = Date.parse(windowStart);
    const windowEndMs = Date.parse(windowEnd);
    const overlapsWindow = (occ: EventOccurrence): boolean =>
      Date.parse(occ.occurrence_start) < windowEndMs &&
      Date.parse(occurrenceEnd(occ.occurrence_start, occ.occurrence_end)) > windowStartMs;

    return this.eventRepo.getVisibleRecurringTemplates(inviteeId, organizerId).flatMap((template) => {
      const occurrences = expandTemplateForOverlap(
        template,
        this.eventRepo.getExceptions(template.id),
        windowStart,
        windowEnd,
      ).filter(overlapsWindow);
      if (occurrences.length === 0) return [];
      const isShared = this.eventRepo.isParticipant(template.id, organizerId);
      return occurrences.map((occ) => ({
        title: isShared ? (occ.event.title ?? template.title) : null,
        startAt: occ.occurrence_start,
        endAt: occurrenceEnd(occ.occurrence_start, occ.occurrence_end),
      }));
    });
  }
}
