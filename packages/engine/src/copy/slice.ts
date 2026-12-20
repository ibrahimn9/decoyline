import type pg from 'pg';

import { SourceRows } from './rows.ts';
import { copyTable } from './table.ts';
import type { CopiedTable, CopyTools, LinkToEmpty } from './table.ts';
import type { TableToMask } from '../mask/index.ts';
import type { PreparedSlice } from '../plan/prepare.ts';
import type { Slice } from '../slice/index.ts';
import type { SqlText } from '../sql/index.ts';
import type { SourceSession, Table } from '../structure/index.ts';

/** Everything decided: which rows, and how each value is written. */
export interface SliceToCopy {
  prepared: Pick<PreparedSlice, 'graph' | 'tables' | 'empties'>;
  slice: Pick<Slice, 'kept'>;
  masks: readonly TableToMask[];
}

/** Reads from one session and writes to one connection. Every lane sees the same snapshot. */
export interface Lane {
  session: SourceSession;
  target: pg.Client;
}

/** Copies the tables of a slice, the largest first, so that the lanes end together. */
export class SliceCopier {
  readonly #slice: SliceToCopy;
  readonly #tools: Omit<CopyTools, 'onRows'>;
  readonly #into: (table: Table, index: number) => SqlText;
  readonly #onRows: (index: number, rows: number) => void;
  readonly #waiting: number[];
  readonly #copied = new Map<number, CopiedTable>();

  constructor(
    slice: SliceToCopy,
    tools: Omit<CopyTools, 'onRows'>,
    into: (table: Table, index: number) => SqlText,
    onRows: (index: number, rows: number) => void = () => undefined,
  ) {
    this.#slice = slice;
    this.#tools = tools;
    this.#into = into;
    this.#onRows = onRows;
    const size = (index: number) =>
      (slice.slice.kept[index]?.size ?? 0) * (slice.masks[index]?.columns.length ?? 0);
    this.#waiting = [...slice.prepared.tables.keys()]
      .filter((index) => slice.prepared.tables[index]?.problem === null)
      .sort((a, b) => size(b) - size(a));
  }

  /** By position in the graph. Tables that can't be copied aren't here. */
  get copied(): ReadonlyMap<number, CopiedTable> {
    return this.#copied;
  }

  /** Takes one table after another until none is waiting. */
  async run({ session, target }: Lane): Promise<void> {
    const { prepared, slice, masks } = this.#slice;
    const reader = new SourceRows(session, prepared.tables, { share: 100, seed: 0n });
    for (let index = this.#waiting.shift(); index !== undefined; index = this.#waiting.shift()) {
      const origin = prepared.tables[index];
      const table = masks[index];
      const kept = slice.kept[index];
      if (!origin || !table || !kept) throw new Error('a table is missing from the slice');
      const position = index;
      const copied = await copyTable(
        reader,
        target,
        {
          index,
          table,
          kept,
          longValues: origin.longValues,
          links: this.#linksOf(index),
          into: this.#into(origin, index),
        },
        {
          ...this.#tools,
          onRows: (rows) => {
            this.#onRows(position, rows);
          },
        },
      );
      this.#copied.set(index, copied);
    }
  }

  /** The links of this table that can point at a row outside the slice. */
  #linksOf(index: number): LinkToEmpty[] {
    const { prepared, slice } = this.#slice;
    return prepared.graph.links.flatMap((link, i): LinkToEmpty[] => {
      const parents = slice.kept[link.parent];
      const columns = prepared.empties[i] ?? [];
      const canPointOutside = link.mode === 'soft' || link.mode === 'cut';
      if (link.child !== index || !canPointOutside || !parents || columns.length === 0) return [];
      return [{ link, columns, parents }];
    });
  }
}
