import { expect, mock, spyOn, test } from 'bun:test';
import { TelegramSessionRepository } from '../../src/database/repositories/telegram-session.repository.ts';
import { encryptBlob } from '../../src/services/crypto/session-crypto.ts';
import { resolveWithConnectedUser } from '../../src/services/telegram-session/connected-user-resolver.ts';
import { createConnectedUserSender } from '../../src/services/telegram-session/connected-user-sender.ts';
import { type BridgeResult, SessionBridge } from '../../src/services/telegram-session/session-bridge.ts';
import { createAgentRunFixture } from '../services/ai/agent-run-helpers.ts';

const MASTER_KEY = Buffer.alloc(32, 0x72);
const cases = (['send', 'lookup'] as const).flatMap((operation, index) =>
  [false, true].map((replacement) => ({ operation, replacement, owner: 91_060_100 + index * 2 + Number(replacement) })),
);

test.each(cases)('an observed expiry survives cancellation without changing a replacement: %j', async ({
  operation,
  replacement,
  owner,
}) => {
  const { db, ctx } = createAgentRunFixture();
  const sessions = new TelegramSessionRepository(db);
  ctx.userRepo.create({ telegram_id: owner, timezone: 'UTC', language: 'en' });
  const checked = encryptBlob(Buffer.from('synthetic checked credential'), MASTER_KEY);
  const fresh = encryptBlob(Buffer.from('synthetic replacement credential'), MASTER_KEY);
  sessions.upsert(owner, checked, '+***00', 'synthetic-owner');
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<BridgeResult>();
  const controller = new AbortController();
  const reason = new DOMException('Synthetic cancellation after dispatch', 'AbortError');
  const notice = mock((_userId: number) => {});
  const temp = spyOn(SessionBridge, 'createTempSessionFile').mockResolvedValue('/tmp/synthetic-cancelled-expiry');
  const cleanup = spyOn(SessionBridge, 'cleanupTempFile').mockResolvedValue();
  const send = spyOn(SessionBridge, 'sendAsUser').mockImplementation(async () => {
    entered.resolve();
    return reply.promise;
  });
  const lookup = spyOn(SessionBridge, 'resolveUsernameAsUser').mockImplementation(async () => {
    entered.resolve();
    return reply.promise;
  });
  const sender = createConnectedUserSender({ sessionRepo: sessions, masterKey: MASTER_KEY, onSessionExpired: notice });
  const pending =
    operation === 'send'
      ? sender(owner, 92_060_101, 'synthetic invitation', undefined, { signal: controller.signal })
      : resolveWithConnectedUser(sessions, MASTER_KEY, owner, 'synthetic_person', controller.signal);
  const observed = pending.then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );
  try {
    await entered.promise;
    if (replacement) sessions.upsert(owner, fresh, '+***11', 'synthetic-owner');
    controller.abort(reason);
    reply.resolve({ success: false, error: 'SESSION_EXPIRED', message: 'Synthetic expiry', reason: 'revoked' });
    expect(await observed).toEqual({ error: reason });
    expect(notice).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    if (replacement) {
      expect(sessions.getActive(owner)).not.toBeNull();
      expect(Buffer.from(sessions.getActive(owner)!.encrypted_session).equals(fresh)).toBe(true);
    } else {
      expect(sessions.getActive(owner)).toBeNull();
      expect(sessions.findByUserId(owner)?.status).toBe('expired');
    }
  } finally {
    reply.resolve({ success: false, error: 'SESSION_EXPIRED', message: 'Synthetic expiry' });
    await observed;
    lookup.mockRestore();
    send.mockRestore();
    cleanup.mockRestore();
    temp.mockRestore();
    db.close();
  }
});
