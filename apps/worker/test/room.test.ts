import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { NoRoomError, Room } from '../src/room.ts';

const GB = 1_000_000_000;
const serverWith = (used: number, mostLog = 0) => {
  const server = { used, space: () => Promise.resolve({ used: server.used, mostLog }) };
  return server;
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('keeps a tenth of the disk free', async () => {
  const room = new Room(100 * GB);
  (await room.reserve(serverWith(40 * GB), 50 * GB))();
  await expect(room.reserve(serverWith(41 * GB), 50 * GB)).rejects.toThrow(
    'The copies server has 49.0 GB left to use, and this needs about 50.0 GB.',
  );
  await expect(room.reserve(serverWith(90 * GB), 0)).rejects.toThrow(NoRoomError);
});

it('keeps room for the transaction log as well, up to its limit', async () => {
  const room = new Room(100 * GB);
  (await room.reserve(serverWith(0, GB), 44 * GB))();
  await expect(room.reserve(serverWith(0, GB), 89.5 * GB)).rejects.toThrow(
    'this needs about 90.5 GB',
  );
  await expect(room.reserve(serverWith(0, 100 * GB), 46 * GB)).rejects.toThrow(
    'this needs about 92.0 GB',
  );
});

it('never promises the same room to two jobs', async () => {
  const room = new Room(100 * GB);
  const server = serverWith(0);
  const both = await Promise.allSettled([
    room.reserve(server, 60 * GB),
    room.reserve(server, 60 * GB),
  ]);
  expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  if (both[0].status === 'fulfilled') both[0].value();
  // The refused one keeps nothing either.
  (await room.reserve(server, 90 * GB))();
});

it('says once that the disk is nearly full, until nobody asks any more', async () => {
  const room = new Room(100 * GB);
  const server = serverWith(90 * GB);
  const onFull = vi.fn();
  const stop = room.watch(server, onFull);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(onFull).not.toHaveBeenCalled();
  server.used += 1;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(onFull).toHaveBeenCalledExactlyOnceWith(expect.any(NoRoomError));
  stop();

  const second = vi.fn();
  room.watch(server, second)();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(second).not.toHaveBeenCalled();
});

it('leaves a server that is gone to whoever uses it', async () => {
  const onFull = vi.fn();
  const stop = new Room(GB).watch({ space: () => Promise.reject(new Error('gone')) }, onFull);
  await vi.advanceTimersByTimeAsync(5_000);
  stop();
  expect(onFull).not.toHaveBeenCalled();
});
