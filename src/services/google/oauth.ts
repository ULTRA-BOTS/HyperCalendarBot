// src/services/google/oauth.ts
import type { Credentials, OAuth2Client } from 'google-auth-library';
import { google } from 'googleapis';
import type { EnvConfig } from '../../config/env.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { UserRepository } from '../../database/repositories/user.repository.ts';
import { decrypt } from '../../utils/crypto.ts';
import { syncLogger } from '../../utils/logger.ts';
import { reportTimeout } from '../incident/timeout-reporter.ts';

export class GoogleNotConnectedError extends Error {
  constructor(public userId: number) {
    super(`Google Calendar not connected for user ${userId}`);
    this.name = 'GoogleNotConnectedError';
  }
}

export class GoogleTokenRevokedError extends Error {
  constructor(public userId: number) {
    super(`Google token revoked for user ${userId}`);
    this.name = 'GoogleTokenRevokedError';
  }
}

const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events',
];

// Minimal Redis interface required for token refresh locking
export interface RedisLockClient {
  set(key: string, value: string, mode: 'NX', expMode: 'EX', seconds: number): Promise<string | null>;
  get(key: string): Promise<string | null>;
  /** Atomic compare-and-delete when the adapter supports native Redis scripts. */
  eval?(script: string, keyCount: number, ...args: string[]): Promise<unknown>;
}

// Token refresh is guarded by a 5-minute window: if the stored token expires
// within this threshold we treat it as expired and refresh proactively.
const REFRESH_THRESHOLD_MS = 5 * 60_000;

/** How long a process waits for another one's token refresh, and how often it looks. */
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 500;

export class GoogleOAuthService {
  constructor(
    private config: EnvConfig,
    private userRepo: UserRepository,
    private syncRepo: GoogleSyncRepository,
    private redis?: RedisLockClient,
  ) {}

  private assertGoogleConfigured(): void {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_CLIENT_SECRET) {
      throw new Error('Google OAuth not configured: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET required');
    }
  }

  isConfigured(): boolean {
    return !!(this.config.GOOGLE_CLIENT_ID && this.config.GOOGLE_CLIENT_SECRET);
  }

  createOAuth2Client(): OAuth2Client {
    this.assertGoogleConfigured();
    return new google.auth.OAuth2(
      this.config.GOOGLE_CLIENT_ID,
      this.config.GOOGLE_CLIENT_SECRET,
      this.config.GOOGLE_REDIRECT_URI,
    );
  }

  generateAuthUrl(stateId: string): string {
    const client = this.createOAuth2Client();
    return client.generateAuthUrl({
      access_type: 'offline',
      scope: GOOGLE_CALENDAR_SCOPES,
      state: stateId,
      prompt: 'consent',
    });
  }

  async exchangeCode(code: string): Promise<{ refreshToken: string; accessToken: string; expiresAt: number }> {
    const client = this.createOAuth2Client();
    const { tokens } = await client.getToken(code);
    if (!tokens.refresh_token) {
      throw new Error('No refresh token received — user may need to revoke and reconnect');
    }
    return {
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token ?? '',
      expiresAt: tokens.expiry_date ?? Date.now() + 3600_000,
    };
  }

  async getAuthClient(userId: number): Promise<OAuth2Client> {
    const user = this.userRepo.findByTelegramId(userId);
    if (!user?.google_refresh_token_enc) {
      throw new GoogleNotConnectedError(userId);
    }

    const connectionGeneration = this.syncRepo.getConnectionGeneration(userId);
    if (connectionGeneration === null) throw new GoogleNotConnectedError(userId);
    const syncState = this.syncRepo.getSyncState(userId);
    if (syncState?.status === 'revoked') {
      throw new GoogleTokenRevokedError(userId);
    }

    if (!this.config.ENCRYPTION_KEY) {
      throw new Error('ENCRYPTION_KEY not configured');
    }

    const refreshToken = decrypt(user.google_refresh_token_enc, this.config.ENCRYPTION_KEY);
    const client = this.createOAuth2Client();

    // Determine if a proactive refresh is needed (token expired or expires within threshold)
    const thresholdIso = new Date(Date.now() + REFRESH_THRESHOLD_MS).toISOString();
    const needsRefresh = !syncState?.expires_at || syncState.expires_at < thresholdIso;

    if (needsRefresh && this.redis) {
      return this.getLockedAuthClient(
        client,
        this.redis,
        userId,
        refreshToken,
        syncState?.access_token,
        connectionGeneration,
      );
    }

    // No Redis or token still valid — set credentials and register token update handler
    client.setCredentials({
      refresh_token: refreshToken,
      access_token: syncState?.access_token ?? undefined,
    });

    client.on('tokens', (newTokens) => {
      this.persistAccessToken(userId, newTokens, connectionGeneration);
    });

    return client;
  }

  private persistAccessToken(userId: number, newTokens: Credentials, connectionGeneration: number): void {
    if (newTokens.access_token) {
      this.syncRepo.updateAccessToken(
        userId,
        newTokens.access_token,
        newTokens.expiry_date ? new Date(newTokens.expiry_date).toISOString() : '',
        connectionGeneration,
      );
    }
  }

  /** Refresh path guarded by a Redis lock so only one process refreshes a user's token at a time. */
  private async getLockedAuthClient(
    client: OAuth2Client,
    redis: RedisLockClient,
    userId: number,
    refreshToken: string,
    storedAccessToken: string | null | undefined,
    connectionGeneration: number,
  ): Promise<OAuth2Client> {
    const lockKey = `gcal:refresh:${userId}:${connectionGeneration}`;
    const lockVal = crypto.randomUUID();
    const acquired = await redis.set(lockKey, lockVal, 'NX', 'EX', 30);
    if (this.syncRepo.getConnectionGeneration(userId) !== connectionGeneration) {
      if (acquired) await this.releaseRefreshLock(redis, lockKey, lockVal, userId);
      throw new Error('Google connection changed while acquiring token refresh lock');
    }

    if (!acquired) {
      // Another process holds the lock — wait for them to finish refreshing
      await this.waitForLockRelease(redis, lockKey);
      // Re-read potentially-refreshed state from DB
      if (this.syncRepo.getConnectionGeneration(userId) !== connectionGeneration) {
        throw new Error('Google connection changed while waiting for token refresh');
      }
      const freshState = this.syncRepo.getSyncState(userId);
      client.setCredentials({
        refresh_token: refreshToken,
        access_token: freshState?.access_token ?? undefined,
      });
      return client;
    }

    // We hold the lock — google-auth-library will refresh on first API call.
    // Release the lock once the tokens event fires.
    client.setCredentials({
      refresh_token: refreshToken,
      access_token: storedAccessToken ?? undefined,
    });

    client.once('tokens', async (newTokens) => {
      try {
        this.persistAccessToken(userId, newTokens, connectionGeneration);
      } catch (err) {
        syncLogger.warn({ err, userId }, 'Failed to persist Google token refresh');
      } finally {
        await this.releaseRefreshLock(redis, lockKey, lockVal, userId);
      }
    });

    return client;
  }

  /** Every release compares the lease atomically; a minimal adapter keeps its bounded TTL. */
  private async releaseRefreshLock(
    redis: RedisLockClient,
    lockKey: string,
    lockVal: string,
    userId: number,
  ): Promise<void> {
    if (!redis.eval) return;
    try {
      await redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
        1,
        lockKey,
        lockVal,
      );
    } catch (err) {
      syncLogger.warn({ err, userId }, 'Failed to release Google refresh lease; bounded TTL remains');
    }
  }

  private async waitForLockRelease(redis: RedisLockClient, lockKey: string): Promise<void> {
    let waited = 0;
    while (waited < LOCK_WAIT_MS) {
      await Bun.sleep(LOCK_POLL_MS);
      waited += LOCK_POLL_MS;
      if (!(await redis.get(lockKey))) return;
    }
    // The holder never released the lock: carry on with whatever the database holds. A later Google
    // call that fails for it fails on its own path, so this counts as absorbed.
    reportTimeout({ kind: 'google_refresh_lock', elapsedMs: waited, limitMs: LOCK_WAIT_MS, recovered: true });
  }

  async revokeToken(refreshToken: string): Promise<void> {
    const client = this.createOAuth2Client();
    try {
      await client.revokeToken(refreshToken);
    } catch (err) {
      syncLogger.warn({ err: err }, 'Token revocation failed (may already be revoked)');
    }
  }

  get scopes(): string {
    return GOOGLE_CALENDAR_SCOPES.join(' ');
  }
}
