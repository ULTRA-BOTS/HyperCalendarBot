// Which event an invitation tool may act on for a given organizer. For the caller's own calendar this is
// everything the caller sees (the group events of their chats included, as before). For a calendar a
// secretary manages it is only what the owner organises personally: EventService.getEvent also returns
// the group events the owner merely sees as a member, and the secretary's delegation never covered those.
import type { CalendarEvent } from '../../../database/types.ts';
import type { AgentContext, SharingCapability, ToolResult } from '../types.ts';

export function getEventForOrganizer(ctx: AgentContext, eventId: number, organizerId: number): CalendarEvent | null {
  const event = ctx.eventService.getEvent(eventId, organizerId);
  if (organizerId === ctx.user.telegram_id) return event;
  return event && event.owner_type !== 'group' && event.user_id === organizerId ? event : null;
}

export function eventNotInOwnerCalendar(eventId: number, ownerId: number): ToolResult {
  return { success: false, error: `Event ${eventId} not found in the calendar of user ${ownerId}.` };
}

/**
 * The denial for an invitation whose event the owner does not personally organise, or null when the
 * secretary may act. An unknown invitation is left to the service, which already answers it.
 */
export function denyInvitationOfForeignEvent(
  ctx: AgentContext,
  invitationRepo: SharingCapability['invitationRepo'],
  invitationId: number,
  ownerId: number,
): ToolResult | null {
  const invitation = invitationRepo.findById(invitationId);
  if (!invitation || getEventForOrganizer(ctx, invitation.event_id, ownerId)) return null;
  return eventNotInOwnerCalendar(invitation.event_id, ownerId);
}
