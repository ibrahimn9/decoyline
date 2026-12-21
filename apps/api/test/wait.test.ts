import { expect, it, vi } from 'vitest';

import { settled } from '../src/http/wait.ts';

const isBusy = (state: string) => state === 'busy';

it('reads once when there is no time to wait', async () => {
  const read = vi.fn(() => Promise.resolve('busy'));
  expect(await settled(undefined, read, isBusy)).toBe('busy');
  expect(read).toHaveBeenCalledTimes(1);
});

it('waits until the work is done, and no longer', async () => {
  const read = vi.fn(() => Promise.resolve(read.mock.calls.length > 2 ? 'done' : 'busy'));
  expect(await settled(30, read, isBusy)).toBe('done');
  expect(read).toHaveBeenCalledTimes(3);
});

it('gives what is there when the time is up', async () => {
  const read = vi.fn(() => Promise.resolve('busy'));
  expect(await settled(1, read, isBusy)).toBe('busy');
  expect(read.mock.calls.length).toBeGreaterThan(1);
});

it('answers not found when the thing is gone meanwhile', async () => {
  await expect(settled(1, () => Promise.resolve(undefined), isBusy)).rejects.toMatchObject({
    code: 'not_found',
  });
});
