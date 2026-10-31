/**
 * Run-local mutation evidence. It decides whether the model's own text may stand (a failed,
 * skipped, unconfirmed or undelivered write means it may not) and supplies the receipt that
 * replaces it (see write-receipt.ts). Receipts describe this run's attempts, not durable intent.
 */
import { EVENT_UPDATE_FIELDS, UNRESOLVED_PLACE } from '../../database/repositories/event.repository.ts';
import { extractEventSummaries } from './event-summaries.ts';
import { normalizeNumericId } from './numeric-id.ts';
import { DELIVERING_TOOLS, type ExecutorDisposition, isMutationTool, SILENT_TOOLS } from './tool-executor.ts';
import { resolveScope } from './tool-handlers/shared.ts';
import type { ToolResult } from './types.ts';
import {
  type EventRef,
  type Invitee,
  type KnownEvent,
  type ReceiptView,
  renderReceipt,
  type WriteOutcome,
} from './write-receipt.ts';

const targets = {
  delete_event: ['event_id', 'scope', 'owner_id'],
  update_event: ['event_id', 'scope', 'owner_id'],
  // No owner_id: event ids are global, so a retry that adds the calendar owner is the same invitation.
  send_invitation: ['event_id', 'invitee_id', 'invitee_username'],
} satisfies { [operation: string]: string[] };
/** Fields update_event can change; the confirmed place is set only by the creator's tap or pin (#620). */
const updateFields = [...EVENT_UPDATE_FIELDS, 'location_abstract'].filter(
  (field) => !Object.hasOwn(UNRESOLVED_PLACE, field),
);
function isTargetOperation(operation: string): operation is keyof typeof targets {
  return Object.hasOwn(targets, operation);
}
function positiveId(value: unknown): number | null {
  const id = normalizeNumericId(value);
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * What makes two calls the same write: the target fields of a target operation, normalized so an
 * id sent as "7" and as 7 collide. Any other write is distinct per attempt.
 */
function attemptIdentity(operation: string, fields: object, attempt: number): number | unknown[] {
  if (!isTargetOperation(operation)) return attempt;
  return targets[operation].map((field) => {
    if (field === 'invitee_username' && Reflect.get(fields, 'invitee_id') !== undefined) return [field, undefined];
    const value: unknown = Reflect.get(fields, field);
    return [field, field.endsWith('_id') ? normalizeNumericId(value) : value];
  });
}
/** update_event is judged field by field; the fields the call actually set. */
function requestedUpdateFields(operation: string, fields: object): string[] {
  if (operation !== 'update_event') return [];
  return updateFields.filter((field) => Reflect.get(fields, field) !== undefined);
}

/** Who a send_invitation call named: the numeric id wins over a username, as in the identity. */
function inviteeOf(fields: object): Invitee | null {
  const id = positiveId(Reflect.get(fields, 'invitee_id'));
  if (id !== null) return { id, username: null };
  const username: unknown = Reflect.get(fields, 'invitee_username');
  const name = typeof username === 'string' ? username.trim().replace(/^@/, '') : '';
  return /^\w{1,64}$/.test(name) ? { id: null, username: name } : null;
}

/** The event a create asked for, from its own input (a failed create returns no event). */
function requestedEvent(fields: object): EventRef | null {
  const title: unknown = Reflect.get(fields, 'title');
  if (typeof title !== 'string' || !title.trim()) return null;
  const start: unknown = Reflect.get(fields, 'start_at');
  return {
    title: title.trim(),
    day: null,
    time: null,
    startAt: typeof start === 'string' ? start : null,
    allDay: Reflect.get(fields, 'all_day') === true,
  };
}

/**
 * The same requested event up to case and spacing of the title, the start instant, the calendar
 * (owner and personal/group scope) and its recurrence: a failed group or recurring create is not
 * the one-off personal event that later succeeded, so that success must not fold it away. An
 * omitted scope means what the chat makes of it, as in the create handler.
 */
function createKeyOf(ref: EventRef | null, owner: number | null, fields: object, isGroup: boolean): string | null {
  if (!ref) return null;
  const startMs = ref.startAt === null ? Number.NaN : Date.parse(ref.startAt);
  const title = ref.title.replace(/\s+/g, ' ').toLocaleLowerCase();
  const scope: unknown = Reflect.get(fields, 'scope');
  const rule: unknown = Reflect.get(fields, 'recurrence_rule');
  return JSON.stringify([
    title,
    Number.isFinite(startMs) ? startMs : ref.startAt,
    ref.allDay,
    owner,
    resolveScope({ scope: typeof scope === 'string' ? scope : undefined }, { isGroup }),
    typeof rule === 'string' && rule.trim() ? rule.replace(/\s+/g, '').toUpperCase() : null,
  ]);
}

/** A write that failed and may still have happened, or whose result was never known. */
function endedUnknown(outcome: WriteOutcome): boolean {
  return !outcome.success && outcome.disposition !== 'skipped' && outcome.mutationState !== 'not_applied';
}

export class WriteOutcomes {
  private readonly outcomes = new Map<string, WriteOutcome>();
  /** Every event this run's successful results carried, so a later write can be named by its title. */
  private readonly events = new Map<number, KnownEvent>();
  private attempts = 0;
  mayHaveMutated = false;
  /** A rendered image reached the chat. */
  private delivered = false;
  /** A render was asked for but sent nothing: it failed, or the throttle skipped it. */
  private deliveryMissed = false;
  /** A silent answering tool (a reaction) reached the chat. */
  private reacted = false;
  speechQuestion = '';

  /**
   * The request was answered by a tool, so a silent final is fine: a picture arrived, or the
   * turn only reacted. A 👍 does not stand in for a picture that was asked for and never came.
   */
  get toolAnswered(): boolean {
    return this.delivered || (this.reacted && !this.deliveryMissed);
  }

  constructor(private readonly writes: ReadonlySet<string> = new Set(Object.keys(targets))) {}

  /** `isGroup`: whether the chat is a group, which decides the scope of a create that names none. */
  record(
    operation: string,
    input: unknown,
    result: ToolResult & { disposition: ExecutorDisposition },
    isGroup = false,
  ): void {
    const fields = typeof input === 'object' && input !== null ? input : {};
    this.noteTurnEffects(operation, result);
    this.noteEvents(fields, result);
    if (!this.writes.has(operation) || !isMutationTool(operation, input) || result.disposition === 'waiting') return;
    const success = result.disposition === 'executed' && result.success;
    const owner = positiveId(Reflect.get(fields, 'owner_id'));
    const requested = operation === 'create_event' ? requestedEvent(fields) : null;
    const attempt = ++this.attempts;
    const identity = attemptIdentity(operation, fields, attempt);
    const outcome: WriteOutcome = {
      operation,
      eventId: positiveId(Reflect.get(fields, 'event_id')) ?? (success ? this.createdEventId(operation, result) : null),
      requested,
      owner,
      invitee: operation === 'send_invitation' ? inviteeOf(fields) : null,
      success,
      disposition: result.disposition,
      mutationState: result.mutationState,
      effect: result.effect,
      unknownRetried: false,
      createKey: createKeyOf(requested, owner, fields, isGroup),
    };
    if (this.foldCreateAttempt(outcome)) return;
    this.storeByField(outcome, identity, requestedUpdateFields(operation, fields));
  }

  /** Keeps the outcome once per written field; a skipped repeat of a recorded write adds nothing. */
  private storeByField(outcome: WriteOutcome, identity: number | unknown[], requestedFields: string[]): void {
    for (const field of requestedFields.length ? requestedFields : [undefined]) {
      const key = JSON.stringify([outcome.operation, identity, field]);
      const earlier = this.outcomes.get(key);
      if (outcome.disposition === 'skipped' && earlier) continue;
      const retriedAfterUnknown =
        outcome.operation === 'send_invitation' &&
        outcome.success &&
        earlier !== undefined &&
        (endedUnknown(earlier) || earlier.unknownRetried);
      this.outcomes.set(key, { ...outcome, field, unknownRetried: outcome.unknownRetried || retriedAfterUnknown });
    }
  }

  /** The id of the event a successful create returned. */
  private createdEventId(operation: string, result: ToolResult): number | null {
    return operation === 'create_event' ? (extractEventSummaries(result.data)?.[0]?.id ?? null) : null;
  }

  /**
   * A create has no target to match a retry by, so the same requested event decides. A later
   * success replaces the failures of that event (an unknown one leaves a duplicate warning); a later
   * failed or skipped try at an event that already exists adds nothing, unless its result is
   * unknown, when the existing one may now be there twice. Returns true when the attempt is folded away.
   */
  private foldCreateAttempt(attempt: WriteOutcome): boolean {
    if (attempt.createKey === null) return false;
    const same = [...this.outcomes].filter(([, outcome]) => outcome.createKey === attempt.createKey);
    if (!attempt.success) {
      const settled = same.find(([, outcome]) => outcome.success)?.[1];
      if (!settled) return false;
      if (endedUnknown(attempt)) settled.unknownRetried = true;
      return true;
    }
    for (const [key, earlier] of same) {
      if (earlier.success) continue;
      this.outcomes.delete(key);
      if (endedUnknown(earlier) || earlier.unknownRetried) attempt.unknownRetried = true;
    }
    return false;
  }

  /** Run-wide flags a tool result sets whether or not it is a recorded write: speech question, mutation, delivery. */
  private noteTurnEffects(operation: string, result: ToolResult & { disposition: ExecutorDisposition }): void {
    if (result.awaitingInput?.kind === 'speech') this.speechQuestion = result.awaitingInput.question;
    if (result.mutationState === 'confirmed' || result.mutationState === 'uncertain') this.mayHaveMutated = true;
    const sent = result.disposition === 'executed' && result.success;
    if (DELIVERING_TOOLS.has(operation)) {
      if (sent) this.delivered = true;
      else this.deliveryMissed = true;
    } else if (SILENT_TOOLS.has(operation) && sent) this.reacted = true;
  }

  /** Remembers the events a successful result carried (title, local start, calendar) to name later writes. */
  private noteEvents(input: object, result: ToolResult & { disposition: ExecutorDisposition }): void {
    if (result.disposition !== 'executed' || !result.success) return;
    const named = positiveId(Reflect.get(input, 'owner_id'));
    for (const event of extractEventSummaries(result.data) ?? []) {
      this.events.set(event.id, {
        title: event.title,
        day: event.date,
        time: event.all_day ? null : (event.time ?? null),
        startAt: null,
        allDay: event.all_day,
        owner: named ?? this.events.get(event.id)?.owner ?? null,
      });
    }
  }

  /**
   * The receipt that replaces the model's text, or null when its text may stand: nothing failed,
   * was skipped, left unconfirmed, declined or went undelivered. A failure a later write of the
   * same target fixed is no longer in the ledger.
   */
  finalNotice(view: ReceiptView, interrupted = false): string | null {
    const needsGuard = [...this.outcomes.values()].some(
      (outcome) =>
        !outcome.success ||
        outcome.unknownRetried ||
        outcome.effect?.kind === 'attendance_declined' ||
        (outcome.effect?.kind === 'invitation' && outcome.effect.delivery !== 'delivered'),
    );
    if (!interrupted && !needsGuard) return null;
    return renderReceipt([...this.outcomes.values()], this.events, view, interrupted);
  }

  /** Every recorded write, clean successes included — for a turn the model left without an answer. */
  summary(view: ReceiptView): string | null {
    return renderReceipt([...this.outcomes.values()], this.events, view, false);
  }
}
