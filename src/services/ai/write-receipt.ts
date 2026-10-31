/**
 * The receipt shown instead of the model's own text when a run had failed, skipped or unconfirmed
 * writes. It reads like an answer, not a ledger: what was done and to which event (title, local
 * time, whose calendar), what was not, for whom, and the one safe next step.
 *
 * Invariants:
 * - No raw ids, attempt counters or internal wording; an event or person that cannot be named is
 *   counted ("3 people"), never shown by id.
 * - Group chats hide every target: no title, time, calendar or name.
 * - A person is named only when the requester may see that name (their own contact, themselves, or
 *   the @username they typed); an id the model supplied never resolves to someone else's profile.
 * - An unknown result is told apart from a rejection: after a rejection nothing changed, after an
 *   unknown result the calendar has to be checked before anything is repeated.
 */
import { TZDate } from '@date-fns/tz';
import { type Messages, t, toLang } from '../../config/constants.ts';
import { describeCalendarDay } from '../../utils/date.ts';
import { localToday } from './day-references.ts';
import { DAY_MS, relativeDayWord } from './empty-agenda.ts';
import type { AgentContext, ToolResult } from './types.ts';

/** The event a write was about. `day`/`time` are local when known; `startAt` is the raw request otherwise. */
export interface EventRef {
  title: string;
  day: string | null;
  time: string | null;
  startAt: string | null;
  allDay: boolean;
}
/** An event the run has seen, with the calendar it lives in when a call named one. */
export interface KnownEvent extends EventRef {
  owner: number | null;
}
export interface Invitee {
  id: number | null;
  username: string | null;
}
export interface WriteOutcome {
  operation: string;
  eventId: number | null;
  /** What a create asked for: a failed create returns no event. */
  requested: EventRef | null;
  /** The calendar owner the call named (`owner_id`), when it named one. */
  owner: number | null;
  invitee: Invitee | null;
  field?: string;
  success: boolean;
  disposition: 'executed' | 'failed' | 'skipped' | 'waiting';
  mutationState?: ToolResult['mutationState'];
  effect?: ToolResult['effect'];
  /** An earlier try at this same write ended unknown: this success may have been written twice. */
  unknownRetried: boolean;
  /** Same event for a create: normalized title, start, calendar (owner and scope) and recurrence. Null for any other write. */
  createKey: string | null;
}

/** What the receipt needs from the run's context; built by `receiptView`. */
export interface ReceiptView {
  language: string;
  timezone: string;
  hideTargets: boolean;
  requesterId: number;
  now: Date;
  /** A name the requester may be shown for this person, or null. Already inert (see `inert`). */
  personLabel: (person: Invitee) => string | null;
  /** The name of a calendar the requester manages as an active secretary, or null. Already inert. */
  calendarOwnerName: (ownerId: number) => string | null;
}

/**
 * Text the model or another user wrote, made safe for the one renderer the receipt goes through
 * (TelegramStreamWriter -> markdownToHtml). That renderer already HTML-escapes `<`, `>` and `&`, so
 * escaping them here would show "&amp;"; it has no way to escape `*`, `_` and backticks, so a
 * title like "_a **b_ c**" would come out as overlapping tags that Telegram rejects, and the
 * receipt would never arrive. Those characters become look-alikes, and line breaks collapse so
 * a title cannot pass itself off as another receipt line.
 */
function inert(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\*/g, '∗').replace(/_/g, '＿').replace(/`/g, 'ˋ');
}

function cleanName(value: string | null | undefined): string | null {
  const name = value ? inert(value).slice(0, 40) : '';
  return name || null;
}

/**
 * A username is only `\w` characters, so an underscore inside it can neither open nor close
 * emphasis; only a leading or trailing run can, and those are the ones swapped.
 */
function inertUsername(username: string): string {
  return username.replace(/^_+|_+$/g, (run) => '＿'.repeat(run.length));
}

export function receiptView(ctx: AgentContext): ReceiptView {
  const requesterId = ctx.user.telegram_id;
  return {
    language: ctx.user.language,
    timezone: ctx.user.timezone,
    hideTargets: ctx.isGroup,
    requesterId,
    now: new Date(),
    personLabel: ({ id, username }) => {
      if (id !== null) {
        if (id === requesterId) return cleanName(ctx.user.first_name);
        return cleanName(ctx.contactRepo?.findByTelegramId(requesterId, id)?.name);
      }
      if (username === null) return null;
      const contact = ctx.contactRepo?.findByUsername(requesterId, username);
      return cleanName(contact?.name) ?? `@${inertUsername(username)}`;
    },
    calendarOwnerName: (ownerId) => {
      const access = ctx.secretary?.secretaryRepo.findByOwnerAndSecretary(ownerId, requesterId);
      return access?.status === 'active' ? cleanName(ctx.userRepo.findByTelegramId(ownerId)?.first_name) : null;
    },
  };
}

type Tr = Messages['writeOutcomes'];
type Standing = 'done' | 'rejected' | 'unknown' | 'skipped';
type InviteStanding = 'sent' | 'created' | 'manual' | 'undelivered' | 'rejected' | 'unknown' | 'skipped';
const INVITE_ORDER: readonly InviteStanding[] = [
  'sent',
  'created',
  'manual',
  'undelivered',
  'rejected',
  'unknown',
  'skipped',
];
type EventOperation = keyof Tr['operations'];

function isEventOperation(operation: string): operation is EventOperation {
  return Object.hasOwn(t('en').writeOutcomes.operations, operation);
}

function standingOf(outcome: WriteOutcome): Standing {
  if (outcome.disposition === 'skipped') return 'skipped';
  if (outcome.success) return 'done';
  return outcome.mutationState === 'not_applied' ? 'rejected' : 'unknown';
}

function inviteStandingOf(outcome: WriteOutcome): InviteStanding {
  const standing = standingOf(outcome);
  if (standing !== 'done') return standing;
  if (outcome.effect?.kind !== 'invitation') return 'created';
  if (outcome.effect.delivery === 'delivered') return 'sent';
  return outcome.effect.delivery === 'manual_forward' ? 'manual' : 'undelivered';
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_TIME = /^\d{2}:\d{2}$/;

/** A real calendar date in `YYYY-MM-DD` form: "2030-02-31" and "01/01/2030" are not. */
function isIsoDay(day: string): boolean {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return ISO_DAY.test(day) && Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day);
}

/** The event's local day and time: as reported, or read from the raw start a create asked for. */
function localDayTime(ref: EventRef, timezone: string): { day: string | null; time: string | null } {
  if (ref.day !== null || ref.startAt === null) return { day: ref.day, time: ref.time };
  const ms = Date.parse(ref.startAt);
  if (!Number.isFinite(ms)) return { day: null, time: null };
  if (!ref.startAt.includes('T') || ref.allDay) return { day: ref.startAt.slice(0, 10), time: null };
  const local = new TZDate(ms, timezone);
  const pad = (value: number) => String(value).padStart(2, '0');
  return {
    day: `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`,
    time: `${pad(local.getHours())}:${pad(local.getMinutes())}`,
  };
}

/** "today, 17:00" / "1 November, 09:00" / "tomorrow", from the event's local day and time. */
function describeWhen(ref: EventRef, view: ReceiptView): string | null {
  const { day, time } = localDayTime(ref, view.timezone);
  if (day === null || !isIsoDay(day)) return null;
  const lang = toLang(view.language);
  const delta = Math.round(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${localToday(view.now, view.timezone).today}T00:00:00Z`)) / DAY_MS,
  );
  const dayText =
    relativeDayWord(t(lang).aiTools.events.emptyAgenda.relativeDay, delta) ?? describeCalendarDay(day, lang).day;
  return time !== null && CLOCK_TIME.test(time) ? `${dayText}, ${time}` : dayText;
}

/**
 * The receipt is the only thing the user reads when the guard fires, and its date comes from a
 * model-supplied string and a stored timezone: a bad one costs the receipt its day and time,
 * never the receipt (an invalid zone makes TZDate and Intl throw RangeError).
 */
function whenOf(ref: EventRef, view: ReceiptView): string | null {
  try {
    return describeWhen(ref, view);
  } catch {
    return null;
  }
}

interface PlainLine {
  base: string;
  reason: string | null;
  fields: string[];
}
interface InviteGroup {
  event: EventRef | null;
  byStanding: Map<InviteStanding, Invitee[]>;
}
type Entry =
  | { kind: 'plain'; line: PlainLine }
  | { kind: 'text'; text: string }
  | { kind: 'invites'; group: InviteGroup };

/** The distinct people of one receipt line: how many, and who is named (the rest are only counted). */
function describePeople(people: readonly Invitee[], view: ReceiptView, tr: Tr): { count: number; text: string } {
  const seen = new Set<string>();
  const names: string[] = [];
  let unnamed = 0;
  for (const person of people) {
    const key = person.id !== null ? `id:${person.id}` : `@${person.username}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = view.hideTargets ? null : view.personLabel(person);
    if (!label) unnamed++;
    else if (!names.includes(label)) names.push(label);
  }
  return { count: seen.size, text: tr.people(names, unnamed) };
}

interface Draft {
  entries: Entry[];
  plain: Map<string, PlainLine>;
  groups: Map<string, InviteGroup>;
}

/** ", <whose calendar>" when the write went to someone else's calendar, otherwise nothing. */
function calendarSuffix(
  outcome: WriteOutcome,
  events: ReadonlyMap<number, KnownEvent>,
  view: ReceiptView,
  tr: Tr,
): string {
  const owner = outcome.owner ?? (outcome.eventId !== null ? (events.get(outcome.eventId)?.owner ?? null) : null);
  if (view.hideTargets || owner === null || owner === view.requesterId) return '';
  const name = view.calendarOwnerName(owner);
  return `, ${name ? tr.calendarOf(name) : tr.delegatedCalendar}`;
}

/** Invitations to one event are told together: the person joins the event's group under their outcome. */
function addInvitation(draft: Draft, outcome: WriteOutcome, invitee: Invitee, ref: EventRef | null): void {
  const groupKey = String(outcome.eventId);
  let group = draft.groups.get(groupKey);
  if (!group) {
    group = { event: ref, byStanding: new Map() };
    draft.groups.set(groupKey, group);
    draft.entries.push({ kind: 'invites', group });
  }
  const inviteStanding = inviteStandingOf(outcome);
  group.byStanding.set(inviteStanding, [...(group.byStanding.get(inviteStanding) ?? []), invitee]);
}

/**
 * The sentence for a successful write whose result is a side effect, not an event change: what
 * reached an invitee (a resend, or a name that could not be read), or a declined attendance.
 * Null for every other outcome.
 */
function effectText(outcome: WriteOutcome, ref: EventRef | null, tr: Tr): string | null {
  if (!outcome.success) return null;
  if (outcome.effect?.kind === 'invitation') {
    return {
      delivered: tr.invitationDelivered,
      manual_forward: tr.invitationManual,
      failed: tr.invitationFailed,
    }[outcome.effect.delivery];
  }
  return outcome.effect?.kind === 'attendance_declined' ? tr.attendanceDeclined(ref?.title ?? null) : null;
}

/** The sentence for one write to an event and, when it did not go through, why. */
function plainLineOf(
  outcome: WriteOutcome,
  ref: EventRef | null,
  calendar: string,
  view: ReceiptView,
  tr: Tr,
): { base: string; reason: string | null } {
  const standing = standingOf(outcome);
  const labels = isEventOperation(outcome.operation) ? tr.operations[outcome.operation] : tr.otherWrite;
  const prefix = standing === 'done' ? labels.done : standing === 'unknown' ? labels.unknown : labels.notDone;
  const when = ref ? whenOf(ref, view) : null;
  const subject = isEventOperation(outcome.operation) ? (ref ? tr.eventNamed(ref.title, when) : tr.anEvent) : tr.change;
  const reason = standing === 'rejected' ? tr.nothingChanged : standing === 'skipped' ? tr.skipped : null;
  return { base: `${prefix}: ${subject}${calendar}`, reason };
}

/** One line for a write to an event; the per-field lines of one event fold into one. */
function addPlainLine(
  draft: Draft,
  outcome: WriteOutcome,
  text: { base: string; reason: string | null },
  tr: Tr,
): void {
  const { base, reason } = text;
  // Only the per-field lines of one event fold into one; two writes to unnamed events stay two.
  const key = outcome.field ? `${outcome.eventId}\u0000${base}\u0000${reason}` : null;
  let line = key ? draft.plain.get(key) : undefined;
  if (!line) {
    line = { base, reason, fields: [] };
    if (key) draft.plain.set(key, line);
    draft.entries.push({ kind: 'plain', line });
  }
  if (outcome.field) {
    const label = Object.hasOwn(tr.fields, outcome.field) ? Reflect.get(tr.fields, outcome.field) : tr.field;
    if (!line.fields.includes(label)) line.fields.push(label);
  }
}

/** Files one recorded write under the kind of line it is told as: an invitation, a side effect or an event change. */
function addOutcome(
  draft: Draft,
  outcome: WriteOutcome,
  events: ReadonlyMap<number, KnownEvent>,
  view: ReceiptView,
  tr: Tr,
): void {
  const known = outcome.eventId !== null ? events.get(outcome.eventId) : undefined;
  const named = known ?? outcome.requested;
  // Every title in the receipt passes through here: it is the model's text or the user's, never ours.
  const ref = view.hideTargets || !named ? null : { ...named, title: inert(named.title) };
  if (outcome.operation === 'send_invitation' && outcome.invitee) {
    addInvitation(draft, outcome, outcome.invitee, ref);
    return;
  }
  const text = effectText(outcome, ref, tr);
  if (text === null) {
    addPlainLine(draft, outcome, plainLineOf(outcome, ref, calendarSuffix(outcome, events, view, tr), view, tr), tr);
    return;
  }
  // Two resends reporting the same delivery are one sentence; a declined attendance is told each time.
  const repeated = draft.entries.some((entry) => entry.kind === 'text' && entry.text === text);
  if (outcome.effect?.kind !== 'invitation' || !repeated) draft.entries.push({ kind: 'text', text });
}

function renderEntry(entry: Entry, view: ReceiptView, tr: Tr): string[] {
  if (entry.kind === 'text') return [entry.text];
  if (entry.kind === 'plain') {
    const { base, fields, reason } = entry.line;
    return [`${base}${fields.length ? tr.changedFields(fields) : ''}${reason ? ` — ${reason}` : ''}.`];
  }
  const { event, byStanding } = entry.group;
  const named = event ? tr.eventTitle(event.title) : tr.theEvent;
  return INVITE_ORDER.flatMap((standing) => {
    const people = byStanding.get(standing);
    if (!people) return [];
    const { count, text } = describePeople(people, view, tr);
    return [tr.invitations[standing](count, named, text)];
  });
}

/**
 * The receipt for every recorded write, in the order the targets first appeared; null when there
 * is nothing to say. Invitations to one event are told together, one line per outcome.
 */
export function renderReceipt(
  outcomes: readonly WriteOutcome[],
  events: ReadonlyMap<number, KnownEvent>,
  view: ReceiptView,
  interrupted: boolean,
): string | null {
  const tr = t(toLang(view.language)).writeOutcomes;
  const draft: Draft = { entries: [], plain: new Map(), groups: new Map() };
  const standings = outcomes.map(standingOf);
  const unknown = standings.includes('unknown');
  const rejected = standings.includes('rejected');
  const duplicateRisk = outcomes.some((outcome) => outcome.unknownRetried);

  for (const outcome of outcomes) addOutcome(draft, outcome, events, view, tr);

  const lines = draft.entries.flatMap((entry) => renderEntry(entry, view, tr));
  if (duplicateRisk) lines.push(tr.retriedAfterUnknown);
  if (unknown) lines.push(tr.checkFirst);
  else if (rejected) lines.push(tr.retry);
  if (interrupted) lines.push(tr.interrupted);
  return lines.join('\n') || null;
}
