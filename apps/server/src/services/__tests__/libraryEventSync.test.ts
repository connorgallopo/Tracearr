import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../librarySync.js', () => ({
  librarySyncService: {
    tombstoneItemsByRatingKey: vi.fn().mockResolvedValue(undefined),
    // Default: item unknown to Tracearr, i.e. a genuine add. Tests covering
    // the metadata-refresh skip flip this to true per call.
    hasActiveItemByRatingKey: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock('../../jobs/librarySyncQueue.js', () => ({
  enqueueLibrarySyncForChange: vi.fn().mockResolvedValue(undefined),
}));

import { librarySyncService } from '../librarySync.js';
import { enqueueLibrarySyncForChange } from '../../jobs/librarySyncQueue.js';
import {
  recordLibraryEvent,
  clearPendingLibraryEventSyncs,
  flushPendingRemovals,
  requestSyncForUnknownKeys,
  UNKNOWN_KEY_COOLDOWN_MS,
} from '../libraryEventSync.js';

const tombstoneMock = vi.mocked(librarySyncService.tombstoneItemsByRatingKey);
const hasItemMock = vi.mocked(librarySyncService.hasActiveItemByRatingKey);
const enqueueMock = vi.mocked(enqueueLibrarySyncForChange);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(async () => {
  clearPendingLibraryEventSyncs();
  await flushPendingRemovals();
  vi.useRealTimers();
});

describe('recordLibraryEvent debounce', () => {
  it('does not enqueue a sync before the debounce window closes', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('enqueues one sync 30s after the first event in a burst', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'b' });
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'c' });

    await vi.advanceTimersByTimeAsync(30_000);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
  });

  it('does not reset the window on later events (fires 30s after the first, not the last)', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });

    await vi.advanceTimersByTimeAsync(20_000);
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'b' });

    // Total elapsed since the first event is 30s even though a second event
    // landed at 20s - the window must not have been pushed back to 50s.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('opens a fresh window for a new burst after the first one closes', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledTimes(1);

    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'b' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('tracks debounce windows independently per server', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });
    await vi.advanceTimersByTimeAsync(15_000);
    recordLibraryEvent({ serverId: 'srv-2', serverName: 'Server 2', type: 'added', itemId: 'b' });

    await vi.advanceTimersByTimeAsync(15_000); // t=30s: srv-1 fires, srv-2 does not
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
    expect(enqueueMock).not.toHaveBeenCalledWith('srv-2');

    await vi.advanceTimersByTimeAsync(15_000); // t=45s: srv-2 fires
    expect(enqueueMock).toHaveBeenCalledWith('srv-2', 0);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('does not let enqueue failures throw out of the timer callback', async () => {
    enqueueMock.mockRejectedValueOnce(new Error('queue unavailable'));
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('clearPendingLibraryEventSyncs cancels windows without enqueuing', async () => {
    recordLibraryEvent({ serverId: 'srv-1', serverName: 'Server 1', type: 'added', itemId: 'a' });
    // Let the known-item probe settle so the window actually opens before
    // the clear - the clear's contract is cancelling opened windows.
    await vi.advanceTimersByTimeAsync(0);
    clearPendingLibraryEventSyncs();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});

describe('recordLibraryEvent metadata-refresh filtering', () => {
  it('skips the sync window when the "added" item is already tracked (Plex refresh, not an add)', async () => {
    hasItemMock.mockResolvedValueOnce(true);

    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'added',
      itemId: 'rk-1',
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(hasItemMock).toHaveBeenCalledWith('srv-1', 'rk-1');
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('opens the sync window for an unknown item (genuine add)', async () => {
    hasItemMock.mockResolvedValueOnce(false);

    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'added',
      itemId: 'rk-2',
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
  });

  it('fails open: a probe error still opens the sync window', async () => {
    hasItemMock.mockRejectedValueOnce(new Error('db unavailable'));

    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'added',
      itemId: 'rk-3',
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
  });

  it('never probes on removal events - tombstone and window fire regardless', async () => {
    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'removed',
      itemId: 'rk-4',
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(hasItemMock).not.toHaveBeenCalled();
    expect(tombstoneMock).toHaveBeenCalledWith('srv-1', ['rk-4']);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
  });
});

describe('recordLibraryEvent tombstoning', () => {
  const removed = (itemId: string, serverId = 'srv-1') =>
    recordLibraryEvent({ serverId, serverName: serverId, type: 'removed', itemId });

  it('removes the items of a burst together, a moment after the first', async () => {
    for (const itemId of ['rk-1', 'rk-2', 'rk-2', 'rk-3']) removed(itemId);
    removed('rk-9', 'srv-2');
    expect(tombstoneMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);

    expect(tombstoneMock.mock.calls).toEqual([
      ['srv-1', ['rk-1', 'rk-2', 'rk-3']],
      ['srv-2', ['rk-9']],
    ]);
  });

  it('removes one batch at a time while a long burst goes on', async () => {
    let finish = () => {};
    tombstoneMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    removed('rk-1');
    await vi.advanceTimersByTimeAsync(2_000);

    removed('rk-2');
    await vi.advanceTimersByTimeAsync(10_000);
    removed('rk-3');
    expect(tombstoneMock).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(tombstoneMock).toHaveBeenCalledTimes(2);
    expect(tombstoneMock).toHaveBeenLastCalledWith('srv-1', ['rk-2', 'rk-3']);
  });

  it('tries a failed batch again with the next one, and gives up on it after three attempts', async () => {
    for (let i = 0; i < 3; i++) tombstoneMock.mockRejectedValueOnce(new Error('db unavailable'));
    removed('rk-1');
    await vi.advanceTimersByTimeAsync(2_000);
    removed('rk-2');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(tombstoneMock.mock.calls.map(([, itemIds]) => [...itemIds].sort())).toEqual([
      ['rk-1'],
      ['rk-1', 'rk-2'],
      ['rk-1', 'rk-2'],
    ]);

    removed('rk-3');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(tombstoneMock).toHaveBeenLastCalledWith('srv-1', ['rk-3']);
  });

  it('does not lose what is waiting when the event stream stops', async () => {
    removed('rk-1');
    removed('rk-2', 'srv-2');

    await flushPendingRemovals('srv-1');
    expect(tombstoneMock.mock.calls).toEqual([['srv-1', ['rk-1']]]);

    await flushPendingRemovals();
    expect(tombstoneMock).toHaveBeenLastCalledWith('srv-2', ['rk-2']);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(tombstoneMock).toHaveBeenCalledTimes(2);
  });

  it('waits for the batch being removed when the event stream stops', async () => {
    let finish = () => {};
    tombstoneMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    removed('rk-1');
    await vi.advanceTimersByTimeAsync(2_000);

    const stopped = vi.fn();
    const stopping = flushPendingRemovals().then(stopped);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stopped).not.toHaveBeenCalled();

    finish();
    await stopping;
  });

  it('does not tombstone on an added event', () => {
    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'added',
      itemId: 'rk-123',
    });

    expect(tombstoneMock).not.toHaveBeenCalled();
  });

  it('does not tombstone a removal event without a resolvable item id', () => {
    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'removed',
      itemId: null,
    });

    expect(tombstoneMock).not.toHaveBeenCalled();
  });

  it('still schedules a sync for a removal event with no item id (tombstone skipped, sync still covers it)', async () => {
    recordLibraryEvent({
      serverId: 'srv-1',
      serverName: 'Server 1',
      type: 'removed',
      itemId: null,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);
  });

  it('does not let a tombstone failure throw synchronously', () => {
    tombstoneMock.mockRejectedValueOnce(new Error('db unavailable'));

    expect(() =>
      recordLibraryEvent({
        serverId: 'srv-1',
        serverName: 'Server 1',
        type: 'removed',
        itemId: 'rk-1',
      })
    ).not.toThrow();
  });
});

describe('requestSyncForUnknownKeys', () => {
  it('offers a playing key the library lacks to one targeted sync per cooldown, however many ticks and windows pass', async () => {
    const server = { id: 'srv-1', name: 'Server 1' };
    for (let tick = 0; tick < 200; tick++) {
      requestSyncForUnknownKeys(server, ['rk-unknown']);
      await vi.advanceTimersByTimeAsync(31_000);
    }

    expect(hasItemMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledWith('srv-1', 0);

    await vi.advanceTimersByTimeAsync(UNKNOWN_KEY_COOLDOWN_MS);
    requestSyncForUnknownKeys(server, ['rk-unknown']);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('skips a key the library already holds, like a server refresh event', async () => {
    hasItemMock.mockResolvedValueOnce(true);
    requestSyncForUnknownKeys({ id: 'srv-1', name: 'Server 1' }, ['rk-known']);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});
