import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { randomInt } from 'node:crypto';
import { createOAuthRedisLock } from '../../../src/bootstrap/redis-adapters.ts';
import type { EnvConfig } from '../../../src/config/env.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import { GoogleOAuthService, type RedisLockClient } from '../../../src/services/google/oauth.ts';
import { encrypt } from '../../../src/utils/crypto.ts';
import { partialOf } from '../ai/partial-stubs.ts';

function isolatedRedisUrl(): string {
  const raw = process.env.HCB_TEST_REDIS_URL;
  if (!raw) throw new Error('HCB_TEST_REDIS_URL is required for the real Redis OAuth contract');
  const url = new URL(raw);
  if (
    url.protocol !== 'redis:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !url.port ||
    url.port === '6379'
  ) {
    throw new Error('The Redis contract requires its isolated loopback endpoint on a non-default port');
  }
  return raw;
}

test.each([false, true])('production OAuth EVAL preserves lease ownership in real Redis (%s)', async (replaceLease) => {
  const redis = new Bun.RedisClient(isolatedRedisUrl(), {
    autoReconnect: false,
    maxRetries: 0,
    enableOfflineQueue: false,
  });
  const db = new Database(':memory:');
  const evaluations: Promise<unknown>[] = [];
  const userId = randomInt(1, 2 ** 48 - 1);
  let lockKey: string | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await redis.connect();
    runMigrations(db, migrations);
    const users = new UserRepository(db);
    const sync = new GoogleSyncRepository(db);
    const encryptionKey = '0'.repeat(64);
    users.create({ telegram_id: userId });
    users.updateGoogleToken(userId, encrypt('synthetic-refresh-token', encryptionKey));
    sync.upsertSyncState(userId, 'synthetic-scope');
    const generation = sync.getConnectionGeneration(userId);
    if (generation === null) throw new Error('The synthetic connection must exist');
    const expectedKey = `gcal:refresh:${userId}:${generation}`;
    const adapter = createOAuthRedisLock(redis);
    const observedAdapter: RedisLockClient = {
      ...adapter,
      set: (key, value, mode, expiryMode, seconds) => {
        expect(key).toBe(expectedKey);
        lockKey = key;
        return adapter.set(key, value, mode, expiryMode, seconds);
      },
      eval: (script, keyCount, ...args) => {
        // Redis executes the unmodified production script. This observer supplies no fake Lua result.
        const result: Promise<unknown> = adapter.eval(script, keyCount, ...args);
        evaluations.push(result);
        return result;
      },
    };
    const config = partialOf<EnvConfig>('config', {
      GOOGLE_CLIENT_ID: 'synthetic-client',
      GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost/synthetic-callback',
      ENCRYPTION_KEY: encryptionKey,
    });
    const client = await new GoogleOAuthService(config, users, sync, observedAdapter).getAuthClient(userId);
    expect(await redis.get(expectedKey)).toBeString();
    if (replaceLease) await redis.set(expectedKey, 'replacement-lease', 'EX', 30);
    // Emitting the observed refresh result exercises the production listener without a provider request.
    client.emit('tokens', { access_token: 'synthetic-access-token', expiry_date: Date.UTC(2030, 0, 1) });
    expect(evaluations).toHaveLength(1);
    expect(await Promise.all(evaluations)).toEqual([replaceLease ? 0 : 1]);
    expect(await redis.get(expectedKey)).toBe(replaceLease ? 'replacement-lease' : null);
    expect(sync.getSyncState(userId)?.access_token).toBe('synthetic-access-token');
  } catch (error) {
    failure = { error };
  } finally {
    await Promise.allSettled(evaluations);
    try {
      if (lockKey && redis.connected) await redis.del(lockKey);
    } catch (error) {
      failure ??= { error };
    } finally {
      redis.close();
      db.close();
    }
  }
  if (failure) throw failure.error;
});
