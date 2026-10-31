/**
 * What the user reads when a run had failed or skipped writes: the evidence guard's receipt.
 * Built on the real WriteOutcomes and planGuard with synthetic ids (secretary 1001, calendar owner
 * 2002, invitees 3001/3002); the incident is a secretary creating an event in the owner's calendar
 * whose three invitations were then all rejected.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { CalendarProposalRepository } from '../../../src/database/repositories/calendar-proposal.repository.ts';
import { ContactRepository } from '../../../src/database/repositories/contact.repository.ts';
import { SecretaryRepository } from '../../../src/database/repositories/secretary.repository.ts';
import type { ToolRunLedger } from '../../../src/services/ai/agent/tool-round.ts';
import { planGuard } from '../../../src/services/ai/agent/turn-finish.ts';
import { createTurnState } from '../../../src/services/ai/agent/turn-state.ts';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { WRITE_TOOLS } from '../../../src/services/ai/tool-executor.ts';
import type { AgentContext, ToolResult } from '../../../src/services/ai/types.ts';
import { WriteOutcomes } from '../../../src/services/ai/write-outcomes.ts';
import { createAgentRunFixture, makeStreamImpl, setupInvitations } from './agent-run-helpers.ts';

const SECRETARY = 1001;
const OWNER = 2002;
const FRIEND = 3001;
const STRANGER = 3002;

type Recorded = ToolResult & { disposition: 'executed' | 'failed' | 'skipped' };

const created: Recorded = {
  success: true,
  disposition: 'executed',
  mutationState: 'confirmed',
  data: { id: 697, title: 'VR', date: '2026-10-31', time: '17:00', all_day: false },
};
const eventNotFound: Recorded = {
  success: false,
  disposition: 'failed',
  mutationState: 'not_applied',
  error: 'Event not found',
};
const uncertain: Recorded = { success: false, disposition: 'failed', mutationState: 'uncertain', error: 'timeout' };
const createInput = {
  title: 'VR',
  start_at: '2026-10-31T17:00:00Z',
  end_at: '2026-10-31T18:00:00Z',
  owner_id: OWNER,
  scope: 'personal',
};

function ledgerWith(writeOutcomes: WriteOutcomes): ToolRunLedger {
  return { allToolCalls: [], allToolResults: [], toolEvidence: [], seenToolCallKeys: new Set(), writeOutcomes };
}

/** A secretary (1001) whose active write access covers the owner's calendar (2002, "Lena"). */
function secretaryContext(language: 'ru' | 'en', isGroup = false): AgentContext {
  const { db, ctx } = createAgentRunFixture();
  ctx.userRepo.create({ telegram_id: SECRETARY, first_name: 'Alex', timezone: 'UTC', language });
  ctx.userRepo.create({ telegram_id: OWNER, first_name: 'Lena', timezone: 'UTC', language });
  const contactRepo = new ContactRepository(db);
  contactRepo.upsert(SECRETARY, 'Friend', undefined, FRIEND);
  const secretaryRepo = new SecretaryRepository(db);
  const record = secretaryRepo.upsert({ owner_id: OWNER, secretary_id: SECRETARY, permission: 'write' });
  secretaryRepo.updateStatus(record.id, 'active');
  const user = ctx.userRepo.findByTelegramId(SECRETARY);
  if (!user) throw new Error('secretary was not created');
  return {
    ...ctx,
    user,
    contactRepo,
    isGroup,
    secretary: { secretaryRepo, secretaryForLine: undefined, calendarProposalRepo: new CalendarProposalRepository(db) },
  };
}

function receipt(ledger: WriteOutcomes, ctx: AgentContext) {
  const state = createTurnState();
  state.termination = 'normal';
  return planGuard(ctx, state, false, ledgerWith(ledger));
}

/** The incident: one create in the owner's calendar, then three invitations the account cannot see. */
function incident(): WriteOutcomes {
  const ledger = new WriteOutcomes(WRITE_TOOLS);
  ledger.record('create_event', createInput, created);
  ledger.record('send_invitation', { event_id: 697, invitee_username: 'mxtnr' }, eventNotFound);
  ledger.record('send_invitation', { event_id: 697, invitee_id: FRIEND }, eventNotFound);
  ledger.record('send_invitation', { event_id: 697, invitee_id: STRANGER }, eventNotFound);
  return ledger;
}

beforeEach(() => setSystemTime(new Date('2026-10-31T09:00:00Z')));
afterEach(() => setSystemTime());

describe('failed invitations after a delegated create', () => {
  test('ru: says the event exists, whose calendar, who was not invited and what to do next', () => {
    const plan = receipt(incident(), secretaryContext('ru'));
    expect(plan.guarded).toBe(true);
    expect(plan.evidence?.split('\n')).toEqual([
      'Создано: событие «VR» (сегодня, 17:00), календарь: Lena.',
      'Приглашения на «VR» не отправлены: @mxtnr, Friend и ещё 1 человек.',
      'Скажи, что повторить: уже выполненное я повторять не буду.',
    ]);
  });

  test('en: the same receipt', () => {
    const plan = receipt(incident(), secretaryContext('en'));
    expect(plan.evidence?.split('\n')).toEqual([
      'Created: event “VR” (today, 17:00), calendar: Lena.',
      'The invitations to “VR” were not sent: @mxtnr, Friend and 1 more.',
      'Tell me what to repeat: I will not redo what already went through.',
    ]);
  });

  test.each(['ru', 'en'] as const)('%s: never leaks ids, attempt jargon or the meta sentence', (language) => {
    const evidence = receipt(incident(), secretaryContext(language)).evidence ?? '';
    for (const forbidden of [
      /#\d/,
      /\d{4}/,
      'Попытка',
      'попытк',
      'Attempt',
      'attempt',
      'отклонён до',
      'rejected before',
    ]) {
      expect(evidence).not.toMatch(forbidden);
    }
    expect(evidence).not.toContain('697');
    expect(evidence).not.toContain(String(STRANGER));
  });

  test('an invitee nobody can name is counted, not shown by id', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, created);
    ledger.record('send_invitation', { event_id: 697, invitee_id: 1540163806 }, eventNotFound);
    ledger.record('send_invitation', { event_id: 697, invitee_id: 1036935353 }, eventNotFound);
    expect(receipt(ledger, secretaryContext('ru')).evidence?.split('\n')[1]).toBe(
      'Приглашения на «VR» не отправлены: 2 человека.',
    );
  });

  test('a calendar the account no longer manages is not named', () => {
    const ctx = secretaryContext('ru');
    const record = ctx.secretary?.secretaryRepo.findByOwnerAndSecretary(OWNER, SECRETARY);
    if (!record) throw new Error('secretary record missing');
    ctx.secretary?.secretaryRepo.updateStatus(record.id, 'revoked');
    const evidence = receipt(incident(), ctx).evidence ?? '';
    expect(evidence).not.toContain('Lena');
    expect(evidence).toContain('календарь, который ты ведёшь как секретарь');
  });

  test('a group chat shows no title, time, calendar, name or count of ids', () => {
    const ru = receipt(incident(), secretaryContext('ru', true)).evidence ?? '';
    expect(ru.split('\n')).toEqual([
      'Создано: событие.',
      'Приглашения на событие не отправлены: 3 человека.',
      'Скажи, что повторить: уже выполненное я повторять не буду.',
    ]);
    const en = receipt(incident(), secretaryContext('en', true)).evidence ?? '';
    expect(en).not.toMatch(/VR|Lena|mxtnr|17:00/);
  });
});

describe('when the guard fires', () => {
  test('a clean success is not guarded', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, created);
    ledger.record(
      'send_invitation',
      { event_id: 697, invitee_id: FRIEND },
      {
        success: true,
        disposition: 'executed',
        mutationState: 'confirmed',
        effect: { kind: 'invitation', delivery: 'delivered' },
      },
    );
    const plan = receipt(ledger, secretaryContext('ru'));
    expect(plan).toEqual({ evidence: null, silent: false, validationNotice: null, guarded: false });
  });

  test('a failure that a later write of the same event fixed is not reported and does not guard', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, { ...eventNotFound, error: 'Event time is in the past' });
    ledger.record('create_event', { ...createInput, force: true }, created);
    ledger.record('send_invitation', { event_id: 697, invitee_id: FRIEND }, eventNotFound);
    ledger.record(
      'send_invitation',
      { event_id: 697, invitee_id: FRIEND },
      {
        success: true,
        disposition: 'executed',
        mutationState: 'confirmed',
        effect: { kind: 'invitation', delivery: 'delivered' },
      },
    );
    const plan = receipt(ledger, secretaryContext('ru'));
    expect(plan.evidence).toBeNull();
    expect(plan.guarded).toBe(false);
  });

  test('a recovered failure beside a real one reports only the real one', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, eventNotFound);
    ledger.record('create_event', createInput, created);
    ledger.record('send_invitation', { event_id: 697, invitee_id: FRIEND }, eventNotFound);
    expect(receipt(ledger, secretaryContext('ru')).evidence?.split('\n')).toEqual([
      'Создано: событие «VR» (сегодня, 17:00), календарь: Lena.',
      'Приглашение на «VR» не отправлено: Friend.',
      'Скажи, что повторить: уже выполненное я повторять не буду.',
    ]);
  });

  test('a create of a different event does not erase a failed create', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, eventNotFound);
    ledger.record('create_event', { ...createInput, title: 'Other' }, created);
    expect(receipt(ledger, secretaryContext('ru')).evidence).toContain('Не создано: событие «VR» (сегодня, 17:00)');
  });
});

describe('an unknown result', () => {
  test('is neither a failure nor a success, and asks to check before repeating', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, uncertain);
    expect(receipt(ledger, secretaryContext('ru')).evidence?.split('\n')).toEqual([
      'Не удалось подтвердить создание: событие «VR» (сегодня, 17:00), календарь: Lena.',
      'Проверь календарь, прежде чем повторять: сам я ничего не повторяю.',
    ]);
    expect(receipt(ledger, secretaryContext('en')).evidence?.split('\n')).toEqual([
      'Could not confirm creation: event “VR” (today, 17:00), calendar: Lena.',
      'Check the calendar before repeating anything; I never repeat a request on my own.',
    ]);
  });

  test('a retry that worked still carries a duplicate check', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('create_event', createInput, uncertain);
    ledger.record('create_event', createInput, created);
    const plan = receipt(ledger, secretaryContext('ru'));
    expect(plan.guarded).toBe(true);
    expect(plan.evidence?.split('\n')).toEqual([
      'Создано: событие «VR» (сегодня, 17:00), календарь: Lena.',
      'Повторная попытка удалась, но первая могла тоже сработать: проверь календарь на дубль.',
    ]);
  });

  test('a retried invitation after an unknown result carries the duplicate check too', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    const sent: Recorded = {
      success: true,
      disposition: 'executed',
      mutationState: 'confirmed',
      effect: { kind: 'invitation', delivery: 'delivered' },
    };
    ledger.record('send_invitation', { event_id: 1, invitee_id: FRIEND }, uncertain);
    ledger.record('send_invitation', { event_id: 1, invitee_id: FRIEND }, sent);
    const evidence = receipt(ledger, secretaryContext('en')).evidence ?? '';
    expect(evidence).toContain('check the calendar for a duplicate');
  });
});

describe('delivered through a real agent run', () => {
  test('the user reads the receipt, not the model claiming every invitation went out', async () => {
    const { db, ctx, config, sender } = createAgentRunFixture();
    setupInvitations(db, ctx);
    ctx.user = { ...ctx.user, language: 'ru' };
    const delivered: string[] = [];
    sender.editMessageText = async (_chatId, _messageId, text) => {
      delivered.push(text);
    };
    const missing = 99_999;
    const script = makeStreamImpl([
      {
        kind: 'tool',
        callId: 'create',
        name: 'create_event',
        input: { title: 'VR', start_at: '2026-10-31T17:00:00Z' },
      },
      { kind: 'tool', callId: 'i1', name: 'send_invitation', input: { event_id: missing, invitee_username: 'mxtnr' } },
      { kind: 'tool', callId: 'i2', name: 'send_invitation', input: { event_id: missing, invitee_id: FRIEND } },
      { kind: 'tool', callId: 'i3', name: 'send_invitation', input: { event_id: missing, invitee_id: STRANGER } },
      { kind: 'text', text: 'Готово, всех пригласил.' },
    ]);
    const result = await new CalendarBotAgent(config, sender, { streamImpl: script.impl }).run(ctx);
    const text = result.responseText;
    expect(text).toContain('Создано: событие «VR» (сегодня, 17:00).');
    expect(text).toContain('Приглашения на событие не отправлены: @mxtnr и ещё 2 человека.');
    expect(text).toContain('Скажи, что повторить');
    expect(text).not.toContain('всех пригласил');
    expect(text).not.toMatch(/Попытк|попытк|#\d/);
    expect(delivered.at(-1)).toContain('Создано: событие «VR»');
  });
});

describe('an invitation effect without a parsable invitee', () => {
  const resend = (delivery: 'delivered' | 'manual_forward' | 'failed'): Recorded => ({
    success: true,
    disposition: 'executed',
    mutationState: 'confirmed',
    effect: { kind: 'invitation', delivery },
  });

  test.each([
    ['failed', 'ru', 'Приглашение создано, но не доставлено.'],
    ['failed', 'en', 'Invitation created; not delivered.'],
    ['manual_forward', 'ru', 'Перешли ссылку из личного чата'],
    ['manual_forward', 'en', 'forward the link'],
  ] as const)('resend_invitation %s (%s) is never reported as a plain success', (delivery, language, expected) => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('resend_invitation', { invitation_id: 41 }, resend(delivery));
    const plan = receipt(ledger, secretaryContext(language));
    expect(plan.guarded).toBe(true);
    expect(plan.evidence).toContain(expected);
    expect(plan.evidence).not.toMatch(/Выполнено|Done:|#\d|41/);
  });

  test('a delivered resend does not guard', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('resend_invitation', { invitation_id: 41 }, resend('delivered'));
    expect(receipt(ledger, secretaryContext('ru'))).toEqual({
      evidence: null,
      silent: false,
      validationNotice: null,
      guarded: false,
    });
  });

  test('a send_invitation whose invitee cannot be read is told as undelivered, not as a done change', () => {
    const ledger = new WriteOutcomes(WRITE_TOOLS);
    ledger.record('send_invitation', { event_id: 697, invitee_username: '!!!' }, resend('failed'));
    const evidence = receipt(ledger, secretaryContext('en')).evidence ?? '';
    expect(evidence).toContain('Invitation created; not delivered.');
    expect(evidence).not.toContain('Done:');
  });
});
