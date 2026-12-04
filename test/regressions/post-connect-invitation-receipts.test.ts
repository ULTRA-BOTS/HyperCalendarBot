// CI/RunPod regression coverage: real repositories + the scene's actual callbacks, no network.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createUserResolverComposer } from '../../src/bot/middleware/user-resolver.ts';
import { createConnectTelegramScene } from '../../src/bot/scenes/connect-telegram.scene.ts';
import {
  beginPostConnectInvitations,
  type PostConnectInvitationDeps,
  postConnectInvitationSummary,
} from '../../src/bot/scenes/connect-telegram-invitations.ts';
import { DatabaseService } from '../../src/database/index.ts';
import { DomainEventBus } from '../../src/services/scheduled/domain-event-bus.ts';
import { DeepLinkService } from '../../src/services/sharing/deep-link-service.ts';
import { InvitationService } from '../../src/services/sharing/invitation-service.ts';
import { flushPromises } from '../helpers/mock-context.ts';

const OWNER = 100;
let db: DatabaseService;
let eventId: number;
let deps: PostConnectInvitationDeps;
const send = mock(async (_owner: number, _recipient: number, _text: string) => true);

beforeEach(() => {
  db = new DatabaseService(':memory:');
  for (const id of [OWNER, 200, 300, 400]) db.users.create({ telegram_id: id, timezone: 'Europe/Belgrade' });
  eventId = db.events.create({
    user_id: OWNER,
    title: 'Receipt boundary',
    start_at: '2099-12-04T12:00:00Z',
    timezone: 'Europe/Belgrade',
  }).id;
  db.telegramSessions.upsert(OWNER, Buffer.from('synthetic-encrypted-fixture'), '+1•••', 'synthetic-phone-hash');
  send.mockReset();
  send.mockImplementation(async () => true);
  deps = {
    eventRepo: db.events,
    userRepo: db.users,
    contactRepo: db.contacts,
    invitationService: new InvitationService(db.invitations, db.events, db.sharingSettings),
    deepLinkService: new DeepLinkService(db.deepLinks),
    botUsername: 'ReceiptFixtureBot',
    sendAsConnectedUser: send,
  };
});
afterEach(() => db.close());

test('all creation failures report zero, not the number of requested recipients', async () => {
  const batch = beginPostConnectInvitations(deps, db.telegramSessions, OWNER, eventId + 100, [200, 300], 'ru');
  const receipts = await batch.completion;
  expect(receipts.every((receipt) => !receipt.created && receipt.outcome === 'failed')).toBe(true);
  expect(send).not.toHaveBeenCalled();
  const text = postConnectInvitationSummary(eventId + 100, receipts, 'ru');
  expect(text).toContain('Создано записей приглашений: 0.');
  expect(text).toContain('Не создано в этом запросе: 2.');
  expect(text).not.toContain('подтвердил приём');
});

test('created and pending never count as transport accepted; false and throws remain unknown without resend', async () => {
  send.mockImplementation(async (_owner, recipient) => {
    if (recipient === 200) return true;
    if (recipient === 300) return false;
    throw new Error('synthetic lost response');
  });
  const batch = beginPostConnectInvitations(deps, db.telegramSessions, OWNER, eventId, [200, 300, 400], 'en');
  expect(batch.initial.map((receipt) => receipt.outcome)).toEqual(['pending', 'pending', 'pending']);
  expect(postConnectInvitationSummary(eventId, batch.initial, 'en')).not.toContain('acknowledged accepting');
  const receipts = await batch.completion;
  expect(receipts.map((receipt) => receipt.outcome)).toEqual(['delivered', 'unconfirmed', 'unconfirmed']);
  expect(send).toHaveBeenCalledTimes(3);
  const text = postConnectInvitationSummary(eventId, receipts, 'en');
  expect(text).toContain('Telegram acknowledged accepting: 1.');
  expect(text).toContain('Delivery result unconfirmed: 2.');
  expect(text).toContain('does not confirm that the recipient read');
  expect(text).toContain('No automatic resend');
});

test('missing personal session is reconnect-required before any dispatch', async () => {
  db.telegramSessions.updateStatus(OWNER, 'expired');
  const batch = beginPostConnectInvitations(deps, db.telegramSessions, OWNER, eventId, [200], 'ru');
  expect((await batch.completion)[0]).toMatchObject({ created: true, outcome: 'reconnect_required' });
  expect(send).not.toHaveBeenCalled();
});

test('missing delivery setup remains distinct from an uncertain external result', async () => {
  const batch = beginPostConnectInvitations(
    { ...deps, deepLinkService: undefined },
    db.telegramSessions,
    OWNER,
    eventId,
    [200],
    'en',
  );
  expect((await batch.completion)[0]).toMatchObject({ created: true, outcome: 'not_configured' });
  expect(send).not.toHaveBeenCalled();
});

test('repeated numeric recipient is one creation and one dispatch', async () => {
  const batch = beginPostConnectInvitations(deps, db.telegramSessions, OWNER, eventId, [200, 200], 'en');
  expect(await batch.completion).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
});

interface EditParams {
  chat_id: number;
  message_id: number;
  text: string;
}
function makeContext(data: string, chatId = OWNER) {
  const state = {};
  return {
    data,
    chatId,
    from: { id: OWNER },
    lang: 'en' as const,
    send: mock(async (_text: string, _options?: unknown) => ({ id: 42, delete: async () => undefined })),
    answer: mock(async (_text?: string): Promise<void> => undefined),
    bot: { api: { editMessageText: mock(async (_params: EditParams) => undefined) } },
    scene: {
      state,
      params: { pendingEventId: eventId, pendingInviteeIds: [200] },
      step: { id: 4, firstTime: false, next: async () => undefined, go: async (_step: number) => undefined },
      exit: mock(async () => true),
      update: async () => undefined,
    },
    is: (type: string | string[]) =>
      Array.isArray(type) ? type.includes('callback_query') : type === 'callback_query',
  };
}
type Context = ReturnType<typeof makeContext>;
type Step = (ctx: Context, next: () => Promise<void>) => Promise<void>;
/** Central fixture boundary for GramIO's private composer representation. */
function steps() {
  const scene = createConnectTelegramScene(
    db.telegramSessions,
    { TELEGRAM_SESSION_MASTER_KEY: '0'.repeat(64) },
    createUserResolverComposer(db),
    deps,
  );
  const internal = scene as unknown as { '~': { composer: { '~': { middlewares: Array<{ fn: Step }> } } } };
  return internal['~'].composer['~'].middlewares.slice(1).map((entry) => entry.fn);
}
const next = async () => undefined;

test('the final receipt edits only this request private acknowledgement', async () => {
  const ctx = makeContext(`ct:send_all:${eventId}`);
  await steps()[4]!(ctx, next);
  expect(ctx.send).toHaveBeenCalledTimes(1);
  expect(ctx.bot.api.editMessageText).toHaveBeenCalledTimes(1);
  expect(ctx.bot.api.editMessageText.mock.calls[0]?.[0]).toMatchObject({ chat_id: OWNER, message_id: 42 });
  expect(ctx.bot.api.editMessageText.mock.calls[0]?.[0].text).toContain('Telegram acknowledged accepting: 1.');
});

test('group callback cannot create or send personal invitations', async () => {
  const ctx = makeContext(`ct:send_all:${eventId}`, -100123);
  await steps()[4]!(ctx, next);
  expect(send).not.toHaveBeenCalled();
  expect(ctx.send).not.toHaveBeenCalled();
  expect(db.invitations.findActiveByEventAndInvitee(eventId, 200)).toBeNull();
});

test('callback event must equal the event of this pending connect flow', async () => {
  const ctx = makeContext(`ct:send_all:${eventId + 1}`);
  await steps()[4]!(ctx, next);
  expect(send).not.toHaveBeenCalled();
  expect(ctx.send).not.toHaveBeenCalled();
});

test('a late delivery cannot edit a receipt after a newer wizard takes ownership', async () => {
  const delivery = Promise.withResolvers<boolean>();
  send.mockImplementation(() => delivery.promise);
  const callbacks = steps();
  const old = makeContext(`ct:send_all:${eventId}`);
  const running = callbacks[4]!(old, next);
  try {
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    const newer = makeContext('');
    newer.scene.step.id = 0;
    newer.scene.step.firstTime = true;
    await callbacks[0]!(newer, next);
    delivery.resolve(true);
    await running;
    expect(old.bot.api.editMessageText).not.toHaveBeenCalled();
    expect(newer.bot.api.editMessageText).not.toHaveBeenCalled();
  } finally {
    delivery.resolve(true);
    await running;
  }
});

test('a replaced flow cannot begin delivery after its callback acknowledgement completes late', async () => {
  const answered = Promise.withResolvers<void>();
  const callbacks = steps();
  const old = makeContext(`ct:send_all:${eventId}`);
  old.answer.mockImplementation(() => answered.promise);
  const running = callbacks[4]!(old, next);
  try {
    const newer = makeContext('');
    newer.scene.step.id = 0;
    newer.scene.step.firstTime = true;
    await callbacks[0]!(newer, next);
    answered.resolve();
    await running;
    expect(send).not.toHaveBeenCalled();
    expect(old.scene.exit).not.toHaveBeenCalled();
    expect(old.send).not.toHaveBeenCalled();
  } finally {
    answered.resolve();
    await running;
  }
});

test('throw after INSERT preserves unknown creation separately from a never-started delivery', async () => {
  const bus = new DomainEventBus();
  bus.on('invitationRoster.changed', () => {
    throw new Error('synthetic listener failure after INSERT');
  });
  deps.invitationService = new InvitationService(db.invitations, db.events, db.sharingSettings, undefined, bus);
  const batch = beginPostConnectInvitations(deps, db.telegramSessions, OWNER, eventId, [200], 'en');
  const receipts = await batch.completion;
  expect(db.invitations.getByEvent(eventId)).toHaveLength(1);
  expect(receipts).toEqual([{ eventId, recipientId: 200, created: 'unknown', outcome: 'creation_unconfirmed' }]);
  expect(send).not.toHaveBeenCalled();
  const text = postConnectInvitationSummary(eventId, receipts, 'en');
  expect(text).toContain('Invitation creation could not be confirmed: 1');
  expect(text).toContain('Delivery did not start');
  expect(text).not.toContain('Not created in this request: 1');
  expect(text).not.toContain('Delivery result unconfirmed');
  expect(text).toContain('No automatic resend');
});

test('callback acknowledgement failure does not cancel the authorized personal send', async () => {
  const ctx = makeContext(`ct:send_all:${eventId}`);
  ctx.answer.mockImplementation(async () => {
    throw new Error('synthetic expired callback acknowledgement');
  });
  await steps()[4]!(ctx, next);
  expect(send).toHaveBeenCalledTimes(1);
  expect(db.invitations.getByEvent(eventId)).toHaveLength(1);
  expect(ctx.send).toHaveBeenCalledTimes(1);
  expect(ctx.bot.api.editMessageText.mock.calls[0]?.[0]).toMatchObject({ chat_id: OWNER, message_id: 42 });
  expect(ctx.bot.api.editMessageText.mock.calls[0]?.[0].text).toContain('Telegram acknowledged accepting: 1.');
});
