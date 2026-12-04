import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import type { GoogleSyncRepository } from '../../../src/database/repositories/google-sync.repository.ts';
import type { CalendarEvent, GoogleSyncState } from '../../../src/database/types.ts';
import type { GoogleSyncJobData } from '../../../src/services/google/sync-queue.ts';
import { makeGoogleJob, makeGoogleQueue } from '../../helpers/google-sync-mocks.ts';
import { mockBullmq } from '../../helpers/mock-bullmq.ts';
import { partialOf } from '../ai/partial-stubs.ts';

// ─── BullMQ mock ───────────────────────────────────────────────────────────────

const mockQueueAdd = mock(async (_name: string, data: GoogleSyncJobData) => makeGoogleJob(data));

mockBullmq({
  Queue: class MockQueue {
    add = mockQueueAdd;
  },
  Worker: class MockWorker {
    on = mock(() => {});
  },
});

const { createPushScheduler } = await import('../../../src/services/google/push-scheduler.ts');

// ─── Helpers ───────────────────────────────────────────────────────────────────

const mockGetSyncState = mock((): GoogleSyncState | null => null);
const mockUpdateSyncFields = mock(() => {});
const scheduledEvent = (fields: Pick<CalendarEvent, 'google_event_id' | 'owner_type'>): CalendarEvent =>
  partialOf<CalendarEvent>('scheduledEvent', fields);
const mockFindById = mock((): CalendarEvent | null =>
  scheduledEvent({
    google_event_id: null,
    owner_type: 'user',
  }),
);

function makeDeps() {
  const syncRepo = partialOf<GoogleSyncRepository>('syncRepo', {
    getSyncState: mockGetSyncState,
    getConnectionGeneration: () => 0,
  });
  const eventRepo = partialOf<EventRepository>('eventRepo', {
    updateSyncFields: mockUpdateSyncFields,
    findById: mockFindById,
    findByIdIncludingSoftDeleted: () => null,
  });
  const queue = makeGoogleQueue({ add: mockQueueAdd });
  return { syncRepo, eventRepo, queue };
}

function makeActiveState(overrides: Partial<GoogleSyncState> = {}): GoogleSyncState {
  return {
    user_id: 1,
    access_token: 'tok',
    expires_at: null,
    scopes: 'calendar',
    status: 'active',
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('createPushScheduler', () => {
  beforeEach(() => {
    mockQueueAdd.mockClear();
    mockGetSyncState.mockReset().mockImplementation(() => null);
    mockUpdateSyncFields.mockClear();
    mockFindById.mockReset().mockImplementation(() => scheduledEvent({ google_event_id: null, owner_type: 'user' }));
  });

  test('does nothing when user has no sync state', async () => {
    mockGetSyncState.mockReturnValueOnce(null);
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'create');
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('does nothing when sync status is revoked', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState({ status: 'revoked' }));
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'create');
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('marks event pending_push and queues create job', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState());
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'create');
    expect(mockUpdateSyncFields).toHaveBeenCalledWith(10, { sync_status: 'pending_push' });
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [
      string,
      { type: string; userId: number; eventId: number; action: string },
    ];
    expect(jobData.type).toBe('push-event');
    expect(jobData.userId).toBe(1);
    expect(jobData.eventId).toBe(10);
    expect(jobData.action).toBe('create');
  });

  test('update with existing google_event_id queues as update', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState());
    mockFindById.mockReturnValueOnce(scheduledEvent({ google_event_id: 'goog-123', owner_type: 'user' }));
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'update');
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string }];
    expect(jobData.action).toBe('update');
  });

  test('update without google_event_id queues as create', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState());
    mockFindById.mockReturnValueOnce(scheduledEvent({ google_event_id: null, owner_type: 'user' }));
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'update');
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string }];
    expect(jobData.action).toBe('create');
  });

  test('update with no matching event does nothing', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState());
    mockFindById.mockReturnValueOnce(null);
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'update');
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  test('delete does not call updateSyncFields but queues job with googleEventId', async () => {
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'delete', {
      googleEventId: 'goog-456',
      calendarId: 'saved-calendar',
      connectionGeneration: 0,
    });
    expect(mockUpdateSyncFields).not.toHaveBeenCalled();
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string; googleEventId: string }];
    expect(jobData.action).toBe('delete');
    expect(jobData.googleEventId).toBe('goog-456');
    expect(mockGetSyncState).not.toHaveBeenCalled();
    expect(jobData).toMatchObject({ calendarId: 'saved-calendar', connectionGeneration: 0 });
  });

  test('delete without googleEventId queues job without googleEventId field', async () => {
    mockGetSyncState.mockReturnValueOnce(makeActiveState());
    const { syncRepo, eventRepo, queue } = makeDeps();
    const schedulePush = createPushScheduler(syncRepo, eventRepo, queue);
    await schedulePush(1, 10, 'delete');
    const [, jobData] = mockQueueAdd.mock.calls[0] as unknown as [string, { action: string; googleEventId?: string }];
    expect(jobData.action).toBe('delete');
    expect(jobData.googleEventId).toBeUndefined();
  });
});
