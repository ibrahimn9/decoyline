import { describe, expect, it } from 'vitest';

import { inOrder } from '../src/slice/ordered.ts';
import type { Work } from '../src/slice/ordered.ts';

const later = (turns: number) =>
  (async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  })();

/** A question whose answer has `parts` parts, each after so many turns. */
function question(name: string, parts: number, turns: number, seen: string[]): Work {
  return async function* () {
    for (let part = 0; part < parts; part += 1) {
      await later(turns);
      yield () => seen.push(`${name}${part}`);
    }
  };
}

describe('questions asked side by side', () => {
  it('count in the order they were asked, also new ones asked on the way', async () => {
    const seen: string[] = [];
    let asked = false;
    let running = 0;
    let most = 0;
    const idle: number[] = [];
    const watched = (work: Work): Work =>
      async function* () {
        running += 1;
        most = Math.max(most, running);
        try {
          yield* work();
        } finally {
          running -= 1;
        }
      };
    const first = [question('a', 3, 9, seen), question('b', 2, 1, seen), question('c', 1, 0, seen)];
    await inOrder(2, (isIdle) => {
      if (first.length > 0) return first.splice(0).map(watched);
      if (seen.includes('b1') && !asked) {
        asked = true;
        return [watched(question('d', 2, 3, seen))];
      }
      // Idle only when every answer counted.
      if (isIdle) idle.push(seen.length);
      return [];
    });
    expect(seen).toEqual(['a0', 'a1', 'a2', 'b0', 'b1', 'c0', 'd0', 'd1']);
    expect(most).toBe(2);
    expect(idle).toEqual([8]);
  });

  it('stop the others at the first failure, and end their answers', async () => {
    const ended: string[] = [];
    const endless = (name: string): Work =>
      async function* () {
        try {
          for (;;) {
            await later(1);
            yield () => undefined;
          }
        } finally {
          ended.push(name);
        }
      };
    const failing: Work = async function* () {
      await later(5);
      yield () => {
        throw new Error('this part fails');
      };
    };
    const once = [failing, endless('x'), endless('y')];
    await expect(inOrder(3, () => once.splice(0))).rejects.toThrow('this part fails');
    expect(ended.sort()).toEqual(['x', 'y']);
  });

  it('let a question that fails fail the whole work', async () => {
    const failing: Work = async function* () {
      await later(2);
      yield* [];
      throw new Error('the source refused');
    };
    const once = [question('a', 1, 0, []), failing];
    await expect(inOrder(2, () => once.splice(0))).rejects.toThrow('the source refused');
  });
});
