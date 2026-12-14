// src/services/google/sync-queue.ts

import type { Database } from 'bun:sqlite';
import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import type { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { type Lang, t } from '../../config/constants.ts';
import type { EnvConfig } from '../../config/env.ts';
import type { EditProposalRepository } from '../../database/repositories/edit-proposal.repository.ts';
import type { EventRepository } from '../../database/repositories/event.repository.ts';
import type { GoogleCalendarRepository } from '../../database/repositories/google-calendar.repository.ts';
import { GooglePushRepository } from '../../database/repositories/google-push.repository.ts';
import type { GoogleSyncRepository } from '../../database/repositories/google-sync.repository.ts';
import type { InvitationRepository } from '../../database/repositories/invitation.repository.ts';
import type { ParticipantRepository } from '../../database/repositories/participant.repository.ts';
import type { ParticipantGoogleSyncRepository } from '../../database/repositories/participant-google-sync.repository.ts';
import { syncLogger } from '../../utils/logger.ts';
import { parseRedisUrl } from '../../utils/redis.ts';
import { EventChangeNotifier } from '../event/event-change-notifier.ts';
import type { ReminderMaterializer } from '../notification/materializer.ts';
import { GoogleCalendarApi, googleGoneStatus } from './calendar-api.ts';
import type { GoogleOAuthService } from './oauth.ts';
import { GooglePushFailures, googlePushRepairJob, PushPayloadSchema, StalePushRetryError } from './push-failure.ts';
import { type GooglePushDisposition, SyncService } from './sync-service.ts';

export type GoogleSyncJobType =
  | 'initial-sync'
  | 'pull-sync'
  | 'reconcile-sync'
  | 'push-event'
  | 'push-participant-event'
  | 'refresh-calendars'
  | 'setup-watch'
  | 'stop-watch'
  | 'cron-sync-tick'
  | 'cron-watch-renewal-tick'
  | 'cron-cleanup-tick';

export interface GoogleSyncJobData {
  type: GoogleSyncJobType;
  userId: number;
  calendarId?: string;
  eventId?: number;
  action?: 'create' | 'update' | 'delete';
  trigger?: 'cron' | 'webhook' | 'manual' | 'startup';
  googleEventId?: string;
  /** Captured when scheduled; absent only on legacy jobs already in Redis. */
  connectionGeneration?: number;
  /** Explicit operator repair of one durable terminal receipt, never set by cron. */
  failureLogId?: number;
}

/** The validated execution contract is distinct from old serialized Redis payloads. */
interface GooglePushExecution {
  type: 'push-event' | 'push-participant-event';
  userId: number;
  eventId: number;
  action: 'create' | 'update' | 'delete';
  connectionGeneration: number;
  target: { kind: 'current' } | { kind: 'captured'; googleEventId: string; calendarId: string };
}

const GooglePushJobSchema = PushPayloadSchema.extend({
  failureLogId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});

type GooglePushJob = z.infer<typeof GooglePushJobSchema>;

type ApiAttemptState =
  | { state: 'not_started' }
  | { state: 'running' }
  | { state: 'returned'; disposition: GooglePushDisposition };

function reconciliationPhase(attempt: ApiAttemptState): 'not_started' | 'unknown' | 'returned_on_previous_connection' {
  if (attempt.state === 'not_started') return 'not_started';
  if (attempt.state === 'running') return 'unknown';
  return attempt.disposition === 'skipped' ? 'not_started' : 'returned_on_previous_connection';
}

export interface ChangeNotifierSyncDeps {
  participantRepo: ParticipantRepository;
  editProposalRepo: EditProposalRepository;
  participantSyncRepo: ParticipantGoogleSyncRepository;
  invitationRepo: InvitationRepository;
  materializer: ReminderMaterializer;
  notifyUser: (userId: number, text: string) => Promise<void>;
  editMessage: (chatId: number, messageId: number, text: string) => Promise<void>;
  sendMessageWithButtons?: (
    userId: number,
    text: string,
    buttons: { text: string; callbackData: string }[][],
  ) => Promise<{ messageId: number; chatId: number } | null>;
  getUserLang: (userId: number) => Lang;
  getUserName: (userId: number) => string;
}

interface GoogleSyncQueueDeps {
  db: Database;
  config: EnvConfig;
  redisUrl: string;
  oauthService: GoogleOAuthService;
  eventRepo: EventRepository;
  syncRepo: GoogleSyncRepository;
  calendarRepo: GoogleCalendarRepository;
  participantSyncRepo?: ParticipantGoogleSyncRepository;
  onSyncComplete?: (userId: number, calendarId: string) => Promise<void>;
  onCalendarsRefreshed?: (userId: number) => Promise<void>;
  onCronSyncTick?: (queue: Queue<GoogleSyncJobData>) => Promise<void>;
  onWatchRenewalTick?: () => Promise<void>;
  onCleanupTick?: () => void;
  sendMessage: (telegramId: number, text: string) => Promise<void>;
  getUserLang?: (userId: number) => Lang;
  syncService?: SyncService;
  createCalendarApi?: (authClient: OAuth2Client) => GoogleCalendarApi;
  changeNotifierDeps?: ChangeNotifierSyncDeps;
}

export function createGoogleSyncQueue(deps: GoogleSyncQueueDeps) {
  const connection = parseRedisUrl(deps.redisUrl);

  const queue = new Queue<GoogleSyncJobData>('google-sync', {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });

  let changeNotifier: EventChangeNotifier | undefined;
  if (deps.changeNotifierDeps) {
    const cnd = deps.changeNotifierDeps;
    changeNotifier = new EventChangeNotifier({
      eventRepo: deps.eventRepo,
      googlePushRepo: new GooglePushRepository(deps.db),
      participantRepo: cnd.participantRepo,
      editProposalRepo: cnd.editProposalRepo,
      participantSyncRepo: cnd.participantSyncRepo,
      invitationRepo: cnd.invitationRepo,
      materializer: cnd.materializer,
      syncQueue: queue,
      syncRepo: deps.syncRepo,
      notifyUser: cnd.notifyUser,
      editMessage: cnd.editMessage,
      getUserLang: cnd.getUserLang,
    });
  }

  const participantHandlerDeps = deps.changeNotifierDeps
    ? {
        eventRepo: deps.eventRepo,
        participantRepo: deps.changeNotifierDeps.participantRepo,
        participantSyncRepo: deps.changeNotifierDeps.participantSyncRepo,
        editProposalRepo: deps.changeNotifierDeps.editProposalRepo,
        invitationRepo: deps.changeNotifierDeps.invitationRepo,
        notifyUser: deps.changeNotifierDeps.notifyUser,
        sendMessageWithButtons: deps.changeNotifierDeps.sendMessageWithButtons,
        getUserLang: deps.changeNotifierDeps.getUserLang,
        getUserName: deps.changeNotifierDeps.getUserName,
      }
    : undefined;

  const syncService =
    deps.syncService ??
    new SyncService(
      deps.db,
      deps.eventRepo,
      deps.syncRepo,
      deps.calendarRepo,
      deps.sendMessage,
      deps.getUserLang,
      deps.participantSyncRepo,
      changeNotifier,
      participantHandlerDeps,
    );

  /** Cron ticks carry no user: they call the configured hook and need no Google client. */
  async function runCronTick(type: GoogleSyncJobType): Promise<boolean> {
    if (type === 'cron-sync-tick') {
      await deps.onCronSyncTick?.(queue);
      return true;
    }
    if (type === 'cron-watch-renewal-tick') {
      await deps.onWatchRenewalTick?.();
      return true;
    }
    if (type === 'cron-cleanup-tick') {
      deps.onCleanupTick?.();
      return true;
    }
    return false;
  }

  /** undefined when the user is not connected to Google or revoked the token: the job is skipped, not failed. */
  async function authClientOrSkip(userId: number, type: GoogleSyncJobType): Promise<OAuth2Client | undefined> {
    try {
      return await deps.oauthService.getAuthClient(userId);
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'GoogleNotConnectedError' || name === 'GoogleTokenRevokedError') {
        syncLogger.warn({ userId, type }, 'Skipping sync — user not connected or token revoked');
        return undefined;
      }
      throw err;
    }
  }

  async function pullSync(api: GoogleCalendarApi, userId: number, calendarId: string | undefined) {
    if (calendarId) {
      await syncService.incrementalPull(api, userId, calendarId);
      return;
    }
    for (const cal of deps.calendarRepo.getEnabledCalendars(userId)) {
      await syncService.incrementalPull(api, userId, cal.google_calendar_id);
    }
  }

  async function reconcileSync(api: GoogleCalendarApi, userId: number, calendarId: string | undefined) {
    const calendarIds = calendarId
      ? [calendarId]
      : deps.calendarRepo.getEnabledCalendars(userId).map((cal) => cal.google_calendar_id);
    for (const id of calendarIds) {
      await syncService.reconcileDeletions(api, userId, id);
    }
  }

  async function runPush(api: GoogleCalendarApi, execution: GooglePushExecution): Promise<GooglePushDisposition> {
    const { type, userId, eventId, action, connectionGeneration, target } = execution;
    if (type === 'push-participant-event') {
      return syncService.pushParticipantEvent(
        api,
        userId,
        eventId,
        action,
        target.kind === 'captured'
          ? { connectionGeneration, googleEventId: target.googleEventId, calendarId: target.calendarId }
          : { connectionGeneration },
      );
    }
    if (action === 'delete' && target.kind === 'current') {
      return syncService.retainUnattemptedOwnerDeletion(userId, eventId, connectionGeneration);
    }
    if (action === 'delete' && target.kind === 'captured') {
      try {
        await api.deleteEvent(target.calendarId, target.googleEventId);
      } catch (err) {
        // 410 confirms this target was deleted; 404 may mean access to its saved calendar was lost.
        if (googleGoneStatus(err) !== 410) throw err;
      }
      return 'confirmed';
    }
    return syncService.pushEvent(api, userId, eventId, action, connectionGeneration);
  }

  async function refreshCalendars(api: GoogleCalendarApi, userId: number) {
    const calendars = await api.listCalendars();
    for (const cal of calendars) {
      deps.calendarRepo.upsertCalendar(userId, {
        google_calendar_id: cal.google_calendar_id,
        calendar_name: cal.calendar_name,
        color: cal.color ?? undefined,
        is_primary: cal.is_primary,
        access_role: cal.access_role,
      });
    }
    await deps.onCalendarsRefreshed?.(userId);
  }

  async function setupWatch(api: GoogleCalendarApi, userId: number, calendarId: string | undefined) {
    if (!calendarId || !deps.config.PUBLIC_DOMAIN) return;
    const cal = deps.calendarRepo.getCalendarByGoogleId(userId, calendarId);
    if (!cal) return;
    await syncService.setupWatchChannel(api, cal.id, calendarId, deps.config.PUBLIC_DOMAIN);
  }

  async function stopWatch(api: GoogleCalendarApi, userId: number) {
    for (const cal of deps.calendarRepo.getCalendars(userId)) {
      for (const ch of deps.calendarRepo.getWatchChannels(cal.id)) {
        await api.stopChannel(ch.channel_id, ch.resource_id);
        deps.calendarRepo.deleteWatchChannel(ch.id);
      }
    }
  }

  async function runApiJob(api: GoogleCalendarApi, data: GoogleSyncJobData): Promise<GooglePushDisposition> {
    const { type, userId, calendarId } = data;
    switch (type) {
      case 'initial-sync':
        if (!calendarId) throw new Error('calendarId required for initial-sync');
        await syncService.initialSync(api, userId, calendarId);
        await deps.onSyncComplete?.(userId, calendarId);
        break;
      case 'pull-sync':
        await pullSync(api, userId, calendarId);
        break;
      case 'reconcile-sync':
        await reconcileSync(api, userId, calendarId);
        break;
      case 'refresh-calendars':
        await refreshCalendars(api, userId);
        break;
      case 'setup-watch':
        await setupWatch(api, userId, calendarId);
        break;
      case 'stop-watch':
        await stopWatch(api, userId);
        break;
    }
    return 'confirmed' as const;
  }

  const pushFailures = new GooglePushFailures(deps);

  function parsePushPayload(job: Job<GoogleSyncJobData>): GooglePushJob {
    const parsed = GooglePushJobSchema.safeParse(job.data);
    if (!parsed.success) {
      const generation = job.data.connectionGeneration;
      if (
        generation !== undefined &&
        (!Number.isSafeInteger(generation) || typeof generation !== 'number' || generation < 0)
      ) {
        // The target can be retained, but an invalid generation supplies no account provenance.
        pushFailures.retainForReconciliation(
          { ...job.data, connectionGeneration: undefined },
          job.id,
          'invalid_connection_generation',
          'not_started',
        );
      }
      throw new UnrecoverableError('Invalid Google push payload; no credentials or external mutation attempted');
    }
    return parsed.data;
  }

  function normalizePushTarget(data: GooglePushJob, jobId: string | undefined): GooglePushJob {
    const { action } = data;
    if ((data.googleEventId === undefined) !== (data.calendarId === undefined)) {
      if (action !== 'delete' && data.googleEventId === undefined && data.failureLogId !== undefined) {
        // Previously queued repairs retained a planned calendar without a Google ID.
        // Only the exact unresolved receipt may normalize this form; ordinary jobs fail closed.
        const receipt = pushFailures.assertRetryCurrent(data.failureLogId, pushFailures.capture(data));
        data = googlePushRepairJob(receipt, data.failureLogId);
      } else {
        pushFailures.retainForReconciliation(data, jobId, 'target_binding_unknown', 'not_started');
        throw new UnrecoverableError(
          'Google push requires both original calendar and event ID; retained for reconciliation',
        );
      }
    }
    return data;
  }

  /** Normalize legacy input once before credentials or external mutation are available. */
  function preparePushExecution(job: Job<GoogleSyncJobData>): GooglePushExecution | undefined {
    if (job.data.type !== 'push-event' && job.data.type !== 'push-participant-event') return undefined;
    let data = parsePushPayload(job);
    const { type, userId, eventId, action } = data;
    // A legacy owner wake-up carries no old external target: it reads today's desired local state.
    const currentOwnerWakeup =
      type === 'push-event' &&
      action !== 'delete' &&
      data.googleEventId === undefined &&
      data.calendarId === undefined &&
      data.failureLogId === undefined;
    if (data.connectionGeneration === undefined && !currentOwnerWakeup) {
      pushFailures.retainForReconciliation(data, job.id, 'legacy_connection_unknown', 'not_started');
      throw new UnrecoverableError('Google push has no proven original connection; retained for reconciliation');
    }
    data = normalizePushTarget(data, job.id);
    if (data.failureLogId !== undefined) {
      pushFailures.assertRetryCurrent(data.failureLogId, pushFailures.capture(data));
    }
    const target: GooglePushExecution['target'] =
      data.googleEventId !== undefined && data.calendarId !== undefined
        ? { kind: 'captured', googleEventId: data.googleEventId, calendarId: data.calendarId }
        : { kind: 'current' };
    const connectionGeneration =
      data.connectionGeneration === undefined
        ? deps.syncRepo.getConnectionGeneration(userId)
        : data.connectionGeneration;
    // Only the explicit legacy owner wake-up can lack a generation here; no connected owner means no write.
    if (connectionGeneration === null) return undefined;
    return { type, userId, eventId, action, connectionGeneration, target };
  }

  function retainUnavailableConnection(
    data: GoogleSyncJobData,
    jobId: string | undefined,
    isPush: boolean,
    attempt: ReturnType<GooglePushFailures['capture']>,
  ): void {
    if (isPush) {
      pushFailures.retainForReconciliation(data, jobId, 'connection_unavailable', 'not_started', attempt);
    }
    if (data.failureLogId !== undefined) {
      throw new UnrecoverableError('Google connection unavailable; this push repair remains failed');
    }
  }

  function completeConfirmedPush(data: GoogleSyncJobData, disposition: GooglePushDisposition): void {
    if (disposition === 'confirmed' || disposition === 'newer_local_change') pushFailures.complete(data);
    else if (data.failureLogId !== undefined) {
      throw new StalePushRetryError('Google push repair was skipped or retained for reconciliation; not resolved');
    }
  }

  async function recordTerminalPushFailure(
    job: Job<GoogleSyncJobData>,
    attempt: ReturnType<GooglePushFailures['capture']>,
    err: unknown,
  ): Promise<void> {
    if (
      !(err instanceof StalePushRetryError) &&
      !(err instanceof StaleGoogleConnectionError) &&
      job.attemptsMade + 1 >= (job.opts?.attempts ?? 5)
    ) {
      await pushFailures.record(attempt, job.id, job.attemptsMade + 1, err).catch((recordError) => {
        syncLogger.error({ err: recordError, jobId: job.id }, 'Failed to persist terminal Google push');
      });
    }
  }

  const attemptConnections = new WeakMap<Job<GoogleSyncJobData>, number>();

  function prepareConnectionAttempt(job: Job<GoogleSyncJobData>, pushExecution: GooglePushExecution | undefined) {
    const { userId } = job.data;
    const connectionGeneration =
      pushExecution?.connectionGeneration ??
      job.data.connectionGeneration ??
      deps.syncRepo.getConnectionGeneration(userId);
    const data = { ...job.data, connectionGeneration: connectionGeneration ?? undefined };
    if (connectionGeneration !== null) attemptConnections.set(job, connectionGeneration);
    const connectionIsCurrent = () =>
      connectionGeneration !== null && deps.syncRepo.getConnectionGeneration(userId) === connectionGeneration;
    const assertConnection = () => {
      if (!connectionIsCurrent()) throw new StaleGoogleConnectionError();
    };
    return { data, connectionIsCurrent, assertConnection };
  }

  const worker = new Worker<GoogleSyncJobData>(
    'google-sync',
    async (job) => {
      const { type, userId, calendarId } = job.data;
      if (await runCronTick(type)) return;

      syncLogger.info({ type, userId, calendarId, jobId: job.id }, 'Processing sync job');

      const isPush = type === 'push-event' || type === 'push-participant-event';
      const pushExecution = preparePushExecution(job);
      if (isPush && !pushExecution) return;
      const { data, connectionIsCurrent, assertConnection } = prepareConnectionAttempt(job, pushExecution);
      let attempt = connectionIsCurrent() ? pushFailures.capture(data) : null;
      let apiAttempt: ApiAttemptState = { state: 'not_started' };
      try {
        if (data.connectionGeneration !== undefined) assertConnection();
        const authClient = await authClientOrSkip(userId, type);
        if (!authClient) {
          retainUnavailableConnection(data, job.id, isPush, attempt);
          return;
        }
        assertConnection();
        const api = deps.createCalendarApi ? deps.createCalendarApi(authClient) : new GoogleCalendarApi(authClient);
        attempt = pushFailures.begin(data);
        apiAttempt = { state: 'running' };
        const disposition = pushExecution ? await runPush(api, pushExecution) : await runApiJob(api, data);
        apiAttempt = { state: 'returned', disposition };
        assertConnection();
        // A confirmed older revision may leave a newer local edit pending; it is not durable rescheduling.
        completeConfirmedPush(data, disposition);
      } catch (err) {
        if (!connectionIsCurrent()) {
          pushFailures.retainForReconciliation(
            data,
            job.id,
            'connection_changed',
            reconciliationPhase(apiAttempt),
            attempt,
            apiAttempt.state === 'returned' ? apiAttempt.disposition : undefined,
          );
          throw new StaleGoogleConnectionError();
        }
        applyGoogleRetryDelay(job, err);
        await recordTerminalPushFailure(job, attempt, err);
        throw err;
      }
    },
    {
      connection,
      concurrency: 1,
    },
  );

  worker.on('failed', (job, err) => {
    if (!job) return;
    syncLogger.error(
      {
        jobId: job.id,
        type: job.data.type,
        userId: job.data.userId,
        err: err,
        attempts: job.attemptsMade,
      },
      'Google sync job failed',
    );

    const errorStr = String(err);
    if (errorStr.includes('invalid_grant') || errorStr.includes('Token has been expired or revoked')) {
      const generation = attemptConnections.get(job) ?? job.data.connectionGeneration;
      if (generation === undefined || deps.syncRepo.getConnectionGeneration(job.data.userId) !== generation) return;
      if (!deps.syncRepo.markRevoked(job.data.userId, generation)) return;
      const revokedLang = deps.getUserLang?.(job.data.userId) ?? 'en';
      deps.sendMessage(job.data.userId, t(revokedLang).gcal_revoked).catch(() => {});
    }
  });

  return { queue, worker, syncService, changeNotifier };
}

class StaleGoogleConnectionError extends UnrecoverableError {
  constructor() {
    super('Google connection changed; this job cannot act on the replacement account');
    this.name = 'StaleGoogleConnectionError';
  }
}

/** Only this live attempt changes: moveToFailed persists its due time, while Redis opts stay exponential. */
function applyGoogleRetryDelay(job: Pick<Job, 'opts' | 'attemptsMade'>, err: unknown): void {
  if (!isGoogleRateLimit(err)) return;
  job.opts.backoff = {
    type: 'fixed',
    delay: Math.max(5000 * 2 ** job.attemptsMade, parseRetryAfter(err) ?? 60_000),
  };
}

function isGoogleRateLimit(err: unknown): boolean {
  if (err instanceof Error && err.message.includes('Rate Limit Exceeded')) return true;
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 429;
}

function retryAfterHeader(err: unknown): unknown {
  if (typeof err !== 'object' || err === null || !('response' in err)) return undefined;
  const response = err.response;
  if (typeof response !== 'object' || response === null || !('headers' in response)) return undefined;
  const headers = response.headers;
  if (headers instanceof Headers) return headers.get('retry-after');
  if (typeof headers !== 'object' || headers === null) return undefined;
  return Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
}

/** Retry-After can be seconds or an HTTP date; an invalid value never schedules an immediate retry. */
function parseRetryAfter(err: unknown): number | undefined {
  const value = retryAfterHeader(err);
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    const delay = seconds * 1000;
    return delay >= 0 && Number.isFinite(delay) ? delay : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const date = Date.parse(value);
  const delay = date - Date.now();
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}
