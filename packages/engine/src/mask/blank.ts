import type { ColumnType } from '../types.ts';

/** What a column needs for its blank (BR-12). */
export interface BlankColumn {
  type: ColumnType;
  nullable: boolean;
  /** In a set that must not repeat: a running number is added. */
  unique: boolean;
  /** Of an enum. */
  firstLabel: string | null;
}

/** The blank of the row with this number, from 0 up. Null is PostgreSQL's NULL. */
export type Blank = (row: number) => string | null;

/** Undefined: this type has no blank that fits, so the column must be masked or kept. */
export function blankOf({ type, nullable, unique, firstLabel }: BlankColumn): Blank | undefined {
  if (nullable) return () => null;
  if (unique) return numbered(type);
  const text = blankText(type, firstLabel);
  return text === undefined ? undefined : () => text;
}

function blankText(type: ColumnType, firstLabel: string | null): string | undefined {
  const { family, base, array, range, multirange, modifier } = type;
  if (array || multirange) return '{}';
  if (range) return 'empty';
  switch (family) {
    case 'text':
      return '';
    case 'integer':
    case 'number':
      return '0';
    case 'boolean':
      return 'false';
    case 'date':
      return base === 'date' ? '1970-01-01' : '1970-01-01 00:00:00';
    case 'time':
      return '00:00:00';
    case 'uuid':
      return uuid(0);
    case 'json':
      return '{}';
    case 'network':
      if (base === 'macaddr') return '00:00:00:00:00:00';
      return base === 'macaddr8' ? '00:00:00:00:00:00:00:00' : '0.0.0.0';
    case 'binary':
      if (base === 'bytea') return '\\x';
      return base === 'bit' ? '0'.repeat(Math.max(1, modifier)) : '';
    case 'enum':
      return firstLabel ?? undefined;
    case 'geometry':
      return GEOMETRY[base];
    case 'document':
      return base === 'jsonpath' ? '$' : '';
    case 'other':
      return base === 'pg_lsn' ? '0/0' : undefined;
  }
}

const GEOMETRY: Readonly<Record<string, string>> = {
  point: '(0,0)',
  line: '{1,0,0}',
  lseg: '[(0,0),(0,0)]',
  box: '(0,0),(0,0)',
  path: '((0,0))',
  polygon: '((0,0))',
  circle: '<(0,0),0>',
};

/** Only types with enough values for a running number. */
function numbered({ family, base, array, range }: ColumnType): Blank | undefined {
  if (array || range) return undefined;
  if (family === 'text' && base !== 'char') return (row) => String(row);
  if (family === 'integer' || family === 'number') return (row) => String(row);
  if (family === 'uuid') return uuid;
  return undefined;
}

const uuid = (number: number) => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
