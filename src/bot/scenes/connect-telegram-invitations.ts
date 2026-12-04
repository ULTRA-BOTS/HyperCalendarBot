// The post-connect handoff is not durable yet (#274). Report only what this invocation observes.
import { t } from '../../config/constants.ts';
import type { ContactRepository } from '../../database/repositories/contact.repository.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { TelegramSessionRepository } from '../../database/repositories/telegram-session.repository.ts';
import type { UserRepository } from '../../database/repositories/user.repository.ts';
import { describeDeliveryError } from '../../services/ai/deliver-message.ts';
import type { InvitationDeliveryReceipt } from '../../services/ai/invitation-receipts.ts';
import type { DeepLinkService } from '../../services/sharing/deep-link-service.ts';
import type { InvitationService } from '../../services/sharing/invitation-service.ts';
import { buildUserSessionInvitationText } from '../../services/telegram-session/invitation-text.ts';
import { logger } from '../../utils/logger.ts';

const deliveryLogger = logger.child({ module: 'post-connect-invitations' });

export interface PostConnectInvitationDeps {
  eventRepo: EventRepository;
  userRepo: UserRepository;
  contactRepo: ContactRepository;
  invitationService: InvitationService;
  sendAsConnectedUser?: (
    inviterId: number,
    targetId: number,
    text: string,
    username?: string,
    meta?: { invitationId?: number },
  ) => Promise<boolean>;
  deepLinkService?: DeepLinkService;
  botUsername?: string;
}

type PostConnectDeliveryOutcome =
  | 'pending'
  | 'delivered'
  | 'reconnect_required'
  | 'not_configured'
  | 'failed'
  | 'unconfirmed';

/** This personal-send path has no manual-forward result; creation and dispatch remain separate. */
export type PostConnectInvitationReceipt = Pick<InvitationDeliveryReceipt, 'eventId' | 'recipientId'> &
  (
    | { created: false; outcome: 'failed' }
    | { created: 'unknown'; outcome: 'creation_unconfirmed' }
    | { created: true; outcome: PostConnectDeliveryOutcome }
  );
interface PendingDelivery {
  initial: PostConnectInvitationReceipt;
  completion: Promise<PostConnectInvitationReceipt>;
}

export function resolveInviteeUsername(
  deps: PostConnectInvitationDeps,
  ownerUserId: number,
  inviteeId: number,
): string | undefined {
  return (
    deps.userRepo.findByTelegramId(inviteeId)?.username ??
    deps.contactRepo.findByTelegramId(ownerUserId, inviteeId)?.username ??
    undefined
  );
}

function settled(receipt: PostConnectInvitationReceipt): PendingDelivery {
  return { initial: receipt, completion: Promise.resolve(receipt) };
}

/** No fallback and no retry: false from the legacy boolean sender cannot prove non-delivery. */
function beginDelivery(
  deps: PostConnectInvitationDeps,
  sessions: Pick<TelegramSessionRepository, 'getActive'>,
  inviterId: number,
  recipientId: number,
  eventId: number,
  lang: 'en' | 'ru',
): PendingDelivery {
  let receipt: PostConnectInvitationReceipt = { eventId, recipientId, created: false, outcome: 'failed' };
  try {
    const username = resolveInviteeUsername(deps, inviterId, recipientId);
    // A throw can follow an INSERT or a synchronous listener; never turn it into a definite rejection.
    receipt = { eventId, recipientId, created: 'unknown', outcome: 'creation_unconfirmed' };
    const result = deps.invitationService.sendInvitation(eventId, inviterId, recipientId, username);
    if (!result.success || !result.invitation)
      return settled({ eventId, recipientId, created: false, outcome: 'failed' });
    const created: Extract<PostConnectInvitationReceipt, { created: true }> = {
      eventId,
      recipientId,
      created: true,
      outcome: 'failed',
    };
    receipt = created;
    const send = deps.sendAsConnectedUser;
    if (!send) return settled({ ...created, outcome: 'not_configured' });
    const invitationId = result.invitation.id;
    if (!sessions.getActive(inviterId)) return settled({ ...created, outcome: 'reconnect_required' });
    const event = deps.eventRepo.findById(eventId, inviterId);
    if (!event) return settled(receipt);
    if (!deps.deepLinkService || !deps.botUsername) return settled({ ...created, outcome: 'not_configured' });
    const link = deps.deepLinkService.createInvitationLink(invitationId, eventId, inviterId);
    const deepLink = deps.deepLinkService.generateUrl(link.code, deps.botUsername);
    const inviterTimezone = deps.userRepo.findByTelegramId(inviterId)?.timezone ?? 'UTC';
    const text = buildUserSessionInvitationText({ event, inviterTimezone, deepLink, lang });
    const initial: PostConnectInvitationReceipt = { ...created, outcome: 'pending' };
    // Preserve the sender's existing queue and bridge deadline. A pending invocation is not a send ACK.
    const completion = Promise.resolve()
      .then(() => send(inviterId, recipientId, text, username, { invitationId }))
      .then(
        (accepted): PostConnectInvitationReceipt => ({
          ...created,
          outcome: accepted === true ? 'delivered' : 'unconfirmed',
        }),
        (err): PostConnectInvitationReceipt => {
          deliveryLogger.warn(
            { err: describeDeliveryError(err), inviterId, eventId, recipientId },
            'Personal invitation result is unconfirmed',
          );
          return { ...created, outcome: 'unconfirmed' };
        },
      );
    return { initial, completion };
  } catch (err) {
    deliveryLogger.warn(
      { err: describeDeliveryError(err), inviterId, eventId, recipientId },
      'Post-connect invitation setup failed',
    );
    return settled(receipt);
  }
}

export function beginPostConnectInvitations(
  deps: PostConnectInvitationDeps,
  sessions: Pick<TelegramSessionRepository, 'getActive'>,
  inviterId: number,
  eventId: number,
  inviteeIds: readonly number[],
  lang: 'en' | 'ru',
): { initial: PostConnectInvitationReceipt[]; completion: Promise<PostConnectInvitationReceipt[]> } {
  const deliveries = [...new Set(inviteeIds)].map((recipientId) =>
    beginDelivery(deps, sessions, inviterId, recipientId, eventId, lang),
  );
  return {
    initial: deliveries.map((delivery) => delivery.initial),
    completion: Promise.all(deliveries.map((delivery) => delivery.completion)),
  };
}

/** Counts describe this invocation only; Telegram acceptance never means human reading. */
export function postConnectInvitationSummary(
  eventId: number,
  receipts: readonly PostConnectInvitationReceipt[],
  lang: 'en' | 'ru',
): string {
  const ct = t(lang).connectTelegram;
  const created = receipts.filter((receipt) => receipt.created === true).length;
  const rejected = receipts.filter((receipt) => receipt.created === false).length;
  const creationUnknown = receipts.filter((receipt) => receipt.created === 'unknown').length;
  const count = (outcome: PostConnectDeliveryOutcome): number =>
    receipts.filter((receipt) => receipt.created === true && receipt.outcome === outcome).length;
  const parts = [ct.pendingForEvent(eventId), ct.pendingCreated(created)];
  if (rejected > 0) parts.push(ct.pendingUncreated(rejected));
  if (creationUnknown > 0) parts.push(ct.pendingCreationUnknown(creationUnknown));
  const formatters = {
    pending: ct.pendingAwaiting,
    delivered: ct.pendingAccepted,
    reconnect_required: ct.pendingReconnect,
    not_configured: ct.pendingUnavailable,
    failed: ct.pendingFailed,
    unconfirmed: ct.pendingUnknown,
  } satisfies Record<PostConnectDeliveryOutcome, (count: number) => string>;
  for (const [outcome, format] of Object.entries(formatters)) {
    const n = receipts.filter((receipt) => receipt.created === true && receipt.outcome === outcome).length;
    if (n > 0) parts.push(format(n));
  }
  if (count('delivered') > 0) parts.push(ct.pendingAcceptanceScope);
  if (count('unconfirmed') > 0 || creationUnknown > 0) parts.push(ct.pendingNoReplay);
  return parts.join('\n');
}
