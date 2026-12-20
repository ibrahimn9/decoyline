import { describe, expect, it } from 'vitest';

import { columnsToEmpty } from '../src/plan/empty.ts';
import type { Column } from '../src/structure/index.ts';

const column = (name: string, more: Partial<Column> = {}): Column =>
  ({
    name,
    nullable: !name.endsWith('!'),
    generated: name.startsWith('='),
    ...more,
  }) as Column;
const table = (names: string[], partitionColumns: string[] = []) => ({
  columns: names.map((name) => column(name)),
  keyColumns: ['id!'],
  partitionColumns,
});
const link = (childColumns: string[], matchFull = false) => ({ childColumns, matchFull });

describe('which columns become empty with a link (BR-22)', () => {
  it('empties one column, and not one that can’t be empty or that PostgreSQL computes', () => {
    const of = table(['id!', 'tenant!', 'owner', '=computed']);
    expect(columnsToEmpty(link(['owner']), of, [])).toEqual(['owner']);
    expect(columnsToEmpty(link(['tenant!', 'owner']), of, [])).toEqual(['owner']);
    expect(columnsToEmpty(link(['tenant!']), of, [])).toBeNull();
    expect(columnsToEmpty(link(['=computed']), of, [])).toBeNull();
    expect(columnsToEmpty(link(['gone']), of, [])).toBeNull();
  });

  it('spares a column that another link or the partitions need', () => {
    const of = table(['tenant', 'owner', 'region'], ['region']);
    expect(columnsToEmpty(link(['tenant', 'owner']), of, [link(['tenant'])])).toEqual(['owner']);
    expect(columnsToEmpty(link(['region', 'owner']), of, [])).toEqual(['owner']);
    expect(columnsToEmpty(link(['tenant']), of, [link(['tenant'])])).toEqual(['tenant']);
  });

  it('empties all columns of a full link, also when another link starts it', () => {
    const of = table(['a', 'b', 'c', 'd!']);
    expect(columnsToEmpty(link(['a', 'b'], true), of, [])).toEqual(['a', 'b']);
    expect(columnsToEmpty(link(['a', 'd!'], true), of, [])).toBeNull();
    expect(columnsToEmpty(link(['a']), of, [link(['a', 'b'], true)])).toEqual(['a', 'b']);
    expect(columnsToEmpty(link(['a']), of, [link(['a', 'd!'], true)])).toBeNull();
    expect(columnsToEmpty(link(['a', 'c']), of, [link(['a', 'd!'], true)])).toEqual(['c']);
  });
});
