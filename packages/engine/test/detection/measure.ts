import { suggest, WORTH_SHOWING } from '../../src/detect/index.ts';
import type { Suggestion } from '../../src/detect/index.ts';
import { Original } from '../../src/original.ts';
import { DETECTION_SET } from './set.ts';
import type { LabelledColumn } from './set.ts';
import { GENERATORS, numbersFrom } from './values.ts';

const ROWS = 200;
/** A suggestion that may be accepted for a whole group (LLD 2 §4). */
const GROUP = 70;

export interface Judged extends LabelledColumn {
  found: Suggestion;
}

export function judgeAll(): Judged[] {
  return DETECTION_SET.map((column, i) => {
    const tools = { language: column.language, random: numbersFrom(i + 1) };
    const values = Array.from(
      { length: ROWS },
      (_, row) => new Original(GENERATORS[column.values](tools, row)),
    );
    const found = suggest({
      table: column.table,
      column: column.column,
      type: { family: column.family, array: false, range: false, problem: null },
      inKey: false,
      values,
      today: '2026-12-20',
    });
    return { ...column, found };
  });
}

const isPersonal = ({ expected }: Judged) => expected !== 'plain';
/** We say what it is. */
const isNamed = ({ found }: Judged) =>
  found.kind !== null && found.kind !== 'plain' && found.confidence >= WORTH_SHOWING;

export interface Score {
  columns: number;
  /** Personal or undecidable columns for which we suggest Keep. The only dangerous mistake. */
  wronglyKeep: Judged[];
  /** Of the columns with a personal kind, how many we name as personal. */
  recall: [number, number];
  /** Of the columns we name as personal, how many are. */
  precision: [number, number];
  /** Of the columns with a personal kind, how many get exactly that kind. */
  rightKind: [number, number];
  /** Of the suggestions sure enough for a group action, how many are exactly right. */
  groupRight: [number, number];
}

export function scoreOf(judged: readonly Judged[]): Score {
  const withKind = judged.filter((c) => isPersonal(c) && c.expected !== null);
  const named = judged.filter(isNamed);
  const group = judged.filter(({ found }) => found.kind !== null && found.confidence >= GROUP);
  return {
    columns: judged.length,
    wronglyKeep: judged.filter((c) => isPersonal(c) && c.found.kind === 'plain'),
    recall: [withKind.filter(isNamed).length, withKind.length],
    precision: [named.filter(isPersonal).length, named.length],
    rightKind: [
      withKind.filter((c) => isNamed(c) && c.found.kind === c.expected).length,
      withKind.length,
    ],
    groupRight: [
      group.filter(({ found, expected }) => found.kind === expected).length,
      group.length,
    ],
  };
}
