/** Delivery facts produced by trusted transport code, never parsed from user or profile text. */
export interface InvitationDeliveryReceipt {
  eventId: number;
  recipientId: number;
  /** delivered is a Telegram transport acknowledgement, never proof that a person read it. */
  outcome: (typeof RECEIPT_OUTCOMES)[number];
}

const RECEIPT_OUTCOMES = [
  'delivered',
  'manual_forward',
  'failed',
  'not_attempted',
  'creation_unconfirmed',
  'unconfirmed',
  'not_configured',
  'pending',
  'reconnect_required',
] as const;
const OUTCOMES = new Set<InvitationDeliveryReceipt['outcome']>(RECEIPT_OUTCOMES);

/** Only the picker's ten numeric identities and finite outcomes can enter this evidence block. */
export function invitationReceiptsBlock(receipts: readonly InvitationDeliveryReceipt[] | undefined): string {
  return JSON.stringify(
    (receipts ?? [])
      .slice(0, 10)
      .filter(
        (receipt) =>
          Number.isSafeInteger(receipt.eventId) &&
          receipt.eventId > 0 &&
          Number.isSafeInteger(receipt.recipientId) &&
          receipt.recipientId > 0 &&
          OUTCOMES.has(receipt.outcome),
      )
      .map(({ eventId, recipientId, outcome }) => ({ eventId, recipientId, outcome })),
  );
}
