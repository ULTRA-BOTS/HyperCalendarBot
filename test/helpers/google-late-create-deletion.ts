import { describe, expect, type Mock, mock, test } from 'bun:test';
import { OAuth2Client } from 'google-auth-library';
import type { EnvConfig } from '../../src/config/env.ts';
import { EditProposalRepository } from '../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../src/database/repositories/event-reminder.repository.ts';
import { GoogleCalendarRepository } from '../../src/database/repositories/google-calendar.repository.ts';
import { GooglePushRepository } from '../../src/database/repositories/google-push.repository.ts';
import { GoogleSyncRepository } from '../../src/database/repositories/google-sync.repository.ts';
import { InvitationRepository } from '../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../src/database/repositories/participant.repository.ts';
import { ParticipantGoogleSyncRepository } from '../../src/database/repositories/participant-google-sync.repository.ts';
import { handleDeleteEvent } from '../../src/services/ai/tool-handlers/events.ts';
import { EventService } from '../../src/services/event/event-service.ts';
import type { GoogleOAuthService } from '../../src/services/google/oauth.ts';
import { GooglePushFailures } from '../../src/services/google/push-failure.ts';
import { createParticipantPushScheduler, createPushScheduler } from '../../src/services/google/push-scheduler.ts';
import { retryFailedGooglePush } from '../../src/services/google/retry-failed-push.ts';
import type { createGoogleSyncQueue, GoogleSyncJobData } from '../../src/services/google/sync-queue.ts';
import { ReminderMaterializer } from '../../src/services/notification/materializer.ts';
import { createEventToolFixture, USER_ID } from '../services/ai/tool-handlers/events-fixtures.ts';
import { GooglePushAckReceiptCodec } from './google-push-ack-receipt.ts';
import { expectLearnedDeletionTarget } from './google-push-uncertainty.ts';
import { makeGoogleApi, makeGoogleQueue, makeQueueAdd } from './google-sync-mocks.ts';
import { awaitOperationBoundary } from './held-operation.ts';
import { flushPromises } from './mock-context.ts';

interface LateCreateDeleteHarness {
  createQueue: typeof createGoogleSyncQueue;
  config: EnvConfig;
  makeOAuthService: (partial: Partial<GoogleOAuthService>) => GoogleOAuthService;
  processJob: (job: {
    id: string;
    name: string;
    data: GoogleSyncJobData;
    attemptsMade: number;
    opts?: { attempts?: number };
  }) => Promise<void>;
  queueAdd: Mock<(name: string, data: GoogleSyncJobData) => Promise<{ id: string }>>;
}

/** The owner file retains its process-wide BullMQ mock and supplies the actual captured worker. */
export function registerLateCreateDeleteTests(harness: LateCreateDeleteHarness): void {
  const capturedProcessor = harness.processJob;
  const mockQueueAdd = harness.queueAdd;
  describe('delete capture retains a late create without granting replay authority', () => {
    for (const scenario of [
      'existing_participant_binding',
      'new_participant_binding',
      'owner_binding',
      'owner_default_binding',
    ] as const) {
      test(`AI delete preserves a create that returns during queue.add (${scenario})`, async () => {
        const { db, ctx } = createEventToolFixture();
        const events = new EventRepository(db);
        const sync = new GoogleSyncRepository(db);
        const calendars = new GoogleCalendarRepository(db);
        const participants = new ParticipantRepository(db);
        const copies = new ParticipantGoogleSyncRepository(db);
        const participantId = 200;
        ctx.userRepo.create({ telegram_id: participantId, timezone: 'UTC' });
        const event = ctx.eventService.createEvent({
          user_id: USER_ID,
          title: 'Create acknowledged before the local delete',
          start_at: new Date(Date.now() + 86_400_000).toISOString(),
          timezone: 'UTC',
        });
        const ownerCreate = scenario === 'owner_binding' || scenario === 'owner_default_binding';
        const creatingUser = ownerCreate ? USER_ID : participantId;
        events.updateSyncFields(event.id, {
          ...(scenario === 'owner_default_binding' ? {} : { google_calendar_id: 'original-owner-calendar' }),
          sync_status: 'pending_push',
          ...(ownerCreate ? {} : { google_event_id: 'original-owner-copy' }),
        });
        participants.add(event.id, participantId, 'accepted');
        if (scenario !== 'new_participant_binding') {
          copies.upsert(participantId, event.id, {
            google_calendar_id: 'original-participant-calendar',
            sync_status: 'pending_push',
            ...(ownerCreate ? { google_event_id: 'original-participant-copy' } : {}),
          });
        }
        const originalMapping = copies.getByUserAndEvent(participantId, event.id);
        const originalOwnerBinding = new GooglePushRepository(db).getBinding(event.id, USER_ID);
        for (const userId of [USER_ID, participantId]) sync.upsertSyncState(userId, 'synthetic-scope');
        const createEntered = Promise.withResolvers<void>();
        const createRelease = Promise.withResolvers<void>();
        const enqueueEntered = Promise.withResolvers<void>();
        const enqueueRelease = Promise.withResolvers<void>();
        const queued: GoogleSyncJobData[] = [];
        const deleteEvent = mock(async (_calendar: string, _id: string) => {});
        let held = false;
        mockQueueAdd.mockImplementation(async (_name, data) => {
          queued.push(data);
          if (!held && data.type === 'push-participant-event') {
            held = true;
            enqueueEntered.resolve();
            await enqueueRelease.promise;
          }
          return { id: 'synthetic-job' };
        });
        const pendingOperations: Promise<unknown>[] = [];

        function expectCreateAcknowledgement(): void {
          const linked = ownerCreate
            ? events.findById(event.id, USER_ID)
            : copies.getByUserAndEvent(participantId, event.id);
          expect(linked?.google_event_id).toBe('confirmed-during-enqueue');
          if (ownerCreate) {
            const acknowledgedBinding = new GooglePushRepository(db).getBinding(event.id, USER_ID)!;
            expect(acknowledgedBinding.google_binding_generation).toBe(
              originalOwnerBinding!.google_binding_generation + 1,
            );
            expect(acknowledgedBinding.google_calendar_id).toBe(
              scenario === 'owner_default_binding' ? 'primary' : 'original-owner-calendar',
            );
          }
          if (scenario === 'existing_participant_binding') {
            expect(copies.getByUserAndEvent(participantId, event.id)?.id).toBe(originalMapping?.id);
          }
        }

        async function processPreCascadeDelete(): Promise<void> {
          // The serial worker may take the accepted job before the producer's enqueue await returns.
          // Its original ID-less payload cannot acquire the mapping established by the prior create.
          if (!ownerCreate) {
            const data = queued[0]!;
            expect(data.type).toBe('push-participant-event');
            expect(data.googleEventId).toBeUndefined();
            expect(data.calendarId).toBeUndefined();
            await capturedProcessor({
              id: 'pre-cascade-idless-delete',
              name: data.type,
              data,
              attemptsMade: 0,
              opts: { attempts: 5 },
            });
            expect(deleteEvent).not.toHaveBeenCalled();
            expect(copies.getByUserAndEvent(participantId, event.id)?.google_event_id).toBe('confirmed-during-enqueue');
            const retained = sync.getRecentLogs(participantId, 10).find((row) => row.action === 'delete');
            expect(retained?.google_event_id).toBe('confirmed-during-enqueue');
            expect(GooglePushAckReceiptCodec.parse(retained!.details!)).toMatchObject({
              outcome: 'delete_not_attempted',
              requiresReconciliation: true,
              connectionGeneration: 0,
              calendarId: null,
              observedMappingId: copies.getByUserAndEvent(participantId, event.id)!.id,
              targetProvenance: 'observed_mapping_without_original_binding',
            });
          }
        }

        async function drainCapturedDeletes(): Promise<void> {
          // Continue the serial drain; participant job zero already ran before the local cascade.
          const pendingJobs = ownerCreate ? queued : queued.slice(1);
          for (const [index, data] of pendingJobs.entries()) {
            const processing = capturedProcessor({
              id: `delete-after-ack-${index}`,
              name: data.type,
              data,
              attemptsMade: 0,
              opts: { attempts: 5 },
            });
            if ((data.googleEventId === undefined) !== (data.calendarId === undefined)) {
              await expect(processing).rejects.toThrow('requires both original calendar and event ID');
            } else {
              await processing;
            }
          }
        }
        try {
          const { queue, changeNotifier } = harness.createQueue({
            db,
            eventRepo: events,
            syncRepo: sync,
            calendarRepo: calendars,
            participantSyncRepo: copies,
            config: harness.config,
            redisUrl: 'redis://localhost:6379',
            oauthService: harness.makeOAuthService({ getAuthClient: async () => new OAuth2Client() }),
            createCalendarApi: () =>
              makeGoogleApi({
                findBotEventCopies: async () => [],
                insertEvent: async () => {
                  createEntered.resolve();
                  await createRelease.promise;
                  return { id: 'confirmed-during-enqueue', etag: '"confirmed"' };
                },
                deleteEvent,
              }),
            sendMessage: async () => {},
            changeNotifierDeps: {
              participantRepo: participants,
              participantSyncRepo: copies,
              editProposalRepo: new EditProposalRepository(db),
              invitationRepo: new InvitationRepository(db),
              materializer: new ReminderMaterializer(
                new EventReminderRepository(db),
                new NotificationPreferencesRepository(db),
              ),
              notifyUser: async () => {},
              editMessage: async () => {},
              getUserLang: () => 'en',
              getUserName: () => 'Synthetic user',
            },
          });
          const createType = ownerCreate ? 'push-event' : 'push-participant-event';
          const create = capturedProcessor({
            id: 'create-before-deletion',
            name: createType,
            data: {
              type: createType,
              userId: creatingUser,
              eventId: event.id,
              action: 'create',
              connectionGeneration: 0,
            },
            attemptsMade: 0,
            opts: { attempts: 5 },
          });
          pendingOperations.push(create);
          await awaitOperationBoundary(createEntered.promise, create);
          const deleting = handleDeleteEvent(
            {
              ...ctx,
              toolOrigin: 'intent_workflow',
              participantRepo: participants,
              eventService: new EventService({ eventRepo: events, changeNotifier }),
              google: {
                googleCalendarRepo: calendars,
                getConnectionGeneration: (userId) => sync.getConnectionGeneration(userId),
                schedulePush: createPushScheduler(sync, events, queue),
                scheduleParticipantPush: createParticipantPushScheduler(sync, copies, queue),
              },
            },
            { event_id: event.id },
          );
          pendingOperations.push(deleting);
          await awaitOperationBoundary(enqueueEntered.promise, deleting);
          createRelease.resolve();
          await create;
          expectCreateAcknowledgement();
          await processPreCascadeDelete();
          enqueueRelease.resolve();
          expect((await deleting).success).toBe(true);
          await flushPromises();
          expect(events.findById(event.id, USER_ID)).toBeNull();
          expect(copies.getByUserAndEvent(participantId, event.id)).toBeNull();

          expect(queued.filter((data) => data.type === 'push-event')).toHaveLength(1);
          expect(queued.filter((data) => data.type === 'push-participant-event')).toHaveLength(1);
          const learnedReceipt = expectLearnedDeletionTarget(
            scenario,
            queued,
            sync,
            participantId,
            creatingUser,
            ownerCreate,
          );
          const repairGetJob = mock(async () => undefined);
          const repairAdd = makeQueueAdd();
          await expect(
            retryFailedGooglePush(
              makeGoogleQueue({ getJob: repairGetJob, add: repairAdd }),
              sync,
              new GooglePushFailures({
                db,
                eventRepo: events,
                syncRepo: sync,
                participantSyncRepo: copies,
                sendMessage: async () => {},
              }),
              learnedReceipt.id,
              true,
            ),
          ).rejects.toThrow('No Google push failure receipt');
          expect(repairGetJob).not.toHaveBeenCalled();
          expect(repairAdd).not.toHaveBeenCalled();

          await drainCapturedDeletes();
          const newCopyDeletes = deleteEvent.mock.calls.filter(([, id]) => id === 'confirmed-during-enqueue');
          expect(newCopyDeletes).toHaveLength(0);
          db.run("UPDATE sync_log SET created_at = datetime('now', '-60 days')");
          sync.pruneOldLogs(30);
          expect(sync.getLogById(learnedReceipt.id)?.details).toBe(learnedReceipt.details);
        } finally {
          createRelease.resolve();
          enqueueRelease.resolve();
          await Promise.allSettled(pendingOperations);
          await flushPromises();
          mockQueueAdd.mockImplementation(async () => ({ id: 'synthetic-job' }));
          db.close();
        }
      });
    }
  });
}
