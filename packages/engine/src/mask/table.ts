import { blankOf } from './blank.ts';
import type { Mask, MaskKind, PathMask, PathRule } from './catalog.ts';
import { birthFake, daysToMove, moveDate } from './dates.ts';
import { MaskError } from './error.ts';
import { notItself, textFake } from './fakes.ts';
import type { FakeContext, MaskSettings } from './fakes.ts';
import { numberPermutation, uuidPermutation } from './ff1.ts';
import type { NumberBits } from './ff1.ts';
import { jsonFake } from './json.ts';
import type { JsonLosses } from './json.ts';
import { deriveKey, digestWith } from './keys.ts';
import type { Digest } from './keys.ts';
import { joinArray, joinRange, splitArray, splitRange } from './literals.ts';
import type { Parts } from './literals.ts';
import { amountFake, largestAmount } from './numbers.ts';
import type { ColumnType } from '../types.ts';

/** What joined columns share, so that equal originals get equal fakes (FR-MSK-04). */
export interface SharedKey {
  /** Part of the key, so it must not change between refreshes. */
  name: string;
  /** The smallest of the group. */
  room: number;
  bits: NumberBits;
  /** PostgreSQL finds `ABC` equal to `abc` here. */
  ignoreCase: boolean;
  /** Spaces at the end don't count here, as in `char(10)`. */
  ignoreEnd: boolean;
}

export type ColumnTreatment =
  { do: 'keep' } | { do: 'leave_out' } | { do: 'mask'; mask: Mask; key: SharedKey };

/** A column of the copy. Columns that PostgreSQL computes aren't here. */
export interface MaskedColumn {
  name: string;
  type: ColumnType;
  nullable: boolean;
  /** Part of a set of columns that must not repeat. */
  unique: boolean;
  firstLabel: string | null;
  /** Labels of its enum that have another name in the copy, because nobody decided (BR-14). */
  labels?: ReadonlyMap<string, string>;
  treatment: ColumnTreatment;
}

/** The columns that say which person or thing a row is about. */
export interface About {
  columns: readonly string[];
  /** The same name means the same people, also in another table. */
  name: string;
  ignoreCase: boolean;
}

export interface TableToMask {
  /** For messages: `crm.customers`. */
  label: string;
  columns: readonly MaskedColumn[];
  /** The primary key; null without one. */
  about: About | null;
  /** For each `basedOn` in use. */
  basedOn: ReadonlyMap<string, About>;
}

export type Cell = string | null;

export interface TableMask {
  /** Columns to read from the source, in this order. Those left out aren't here. */
  read: readonly string[];
  /** Columns to write, in this order. */
  write: readonly string[];
  /**
   * Replaces a batch of rows. The values are PostgreSQL's own texts. Rows must come in the same
   * order each time, because blanks in unique columns count them.
   */
  apply: (rows: readonly (readonly Cell[])[]) => Cell[][];
  /** What was left out of JSON values, by column. Grows with each batch. */
  losses: ReadonlyMap<string, JsonLosses>;
}

/** Told about every original that gets a fake, for the leak check (ADR-010). */
export type Collect = (kind: MaskKind, original: string) => void;

/** Replaces values of one column. `about` has one entry for each value. */
type Items = (originals: readonly string[], about: readonly Cell[]) => Cell[];

/**
 * Makes the function that masks a table. Every value goes through here: a column is kept, masked
 * or blank, and a value that can't be masked throws (ADR-008).
 */
export function maskTable(
  table: TableToMask,
  maskKey: Buffer,
  settings: MaskSettings,
  /** The common keys of each JSON column (ADR-021). */
  commonKeys: ReadonlyMap<string, ReadonlySet<string>>,
  collect: Collect = () => undefined,
): TableMask {
  const losses = new Map<string, JsonLosses>();
  const read: string[] = [];
  const position = (name: string): number => {
    const found = read.indexOf(name);
    return found >= 0 ? found : read.push(name) - 1;
  };
  const guard = <T>(name: string, work: () => T): T => {
    try {
      return work();
    } catch (error) {
      // Any other error could quote a value, so nothing of it goes on, not even as the cause.
      const why = error instanceof MaskError ? error.message : 'a value could not be masked';
      throw new MaskError(`${table.label}.${name}: ${why}`);
    }
  };

  const writers = table.columns.map((column) => {
    const write = writerOf(column);
    const { labels } = column;
    if (!labels) return write;
    const rename = inside(
      column.type,
      each((label) => labels.get(label) ?? label),
    );
    const nobody: Cell[] = [];
    return (rows: Rows, first: number) => rename(write(rows, first), nobody);
  });

  function writerOf(column: MaskedColumn): (rows: Rows, first: number) => Cell[] {
    const { name, treatment } = column;
    const blank = blankOf(column);
    const blankAt = (row: number) => {
      if (!blank) throw new MaskError('there is no blank for a column that can’t be empty');
      return blank(row);
    };
    if (
      treatment.do === 'leave_out' ||
      (treatment.do === 'mask' && treatment.mask.kind === 'blank')
    ) {
      return (rows, first) => guard(name, () => rows.map((_, i) => blankAt(first + i)));
    }
    const at = position(name);
    if (treatment.do === 'keep') return (rows) => rows.map((row) => row[at] ?? null);

    const { mask, key } = treatment;
    const loss = { values: 0, keys: 0 };
    if (mask.kind === 'json') losses.set(name, loss);
    const items = itemsOf(mask, column.type, key, {
      maskKey,
      settings,
      common: commonKeys.get(name) ?? new Set(),
      losses: loss,
      collect,
    });
    const about =
      mask.basedOn === null
        ? mask.kind === 'date'
          ? table.about
          : null
        : (table.basedOn.get(mask.basedOn) ?? null);
    const aboutAt = about?.columns.map(position) ?? [];
    const apply = inside(column.type, items);
    return (rows, first) =>
      guard(name, () => {
        const fakes = apply(
          rows.map((row) => row[at] ?? null),
          rows.map((row) => (about ? aboutText(about, aboutAt, row) : null)),
        );
        // JSON that had to be left out: empty, or the blank if the column can't be empty.
        return fakes.map((fake, i) =>
          fake === null && (rows[i]?.[at] ?? null) !== null ? blankAt(first + i) : fake,
        );
      });
  }

  let done = 0;
  return {
    read,
    write: table.columns.map(({ name }) => name),
    losses,
    apply: (rows) => {
      const columns = writers.map((write) => write(rows, done));
      done += rows.length;
      return rows.map((_, i) => columns.map((column) => column[i] ?? null));
    },
  };
}

type Rows = readonly (readonly Cell[])[];

/** Null if the row doesn't say. */
function aboutText({ name, ignoreCase }: About, at: readonly number[], row: readonly Cell[]): Cell {
  const values = at.map((i) => row[i] ?? null);
  if (values.length === 0 || values.includes(null)) return null;
  const text = JSON.stringify([name, ...values]);
  return ignoreCase ? text.toLowerCase() : text;
}

/** Applies a mask to the values inside arrays and ranges. NULL stays NULL (FR-MSK-07). */
function inside(
  { array, range }: ColumnType,
  items: Items,
): (cells: readonly Cell[], about: readonly Cell[]) => Cell[] {
  const split = array ? splitArray : range ? splitRange : (text: string) => whole(text);
  const join = array ? joinArray : range ? joinRange : (parts: Parts) => parts.items[0] ?? null;
  return (cells, about) => {
    const originals: string[] = [];
    const people: Cell[] = [];
    const parts = cells.map((cell, i) => {
      if (cell === null) return null;
      const found = split(cell);
      for (const item of found.items) {
        if (item === null) continue;
        originals.push(item);
        people.push(about[i] ?? null);
      }
      return found;
    });
    const fakes = items(originals, people);
    let next = 0;
    return parts.map((part) => {
      if (!part) return null;
      return join({
        around: part.around,
        items: part.items.map((item) => (item === null ? null : (fakes[next++] ?? null))),
      });
    });
  };
}

const whole = (text: string): Parts => ({ around: ['', ''], items: [text] });

interface ItemContext {
  maskKey: Buffer;
  settings: MaskSettings;
  common: ReadonlySet<string>;
  losses: JsonLosses;
  collect: Collect;
}

const each =
  (fake: (original: string, about: Cell) => Cell): Items =>
  (originals, about) =>
    originals.map((original, i) => fake(original, about[i] ?? null));

function itemsOf(mask: Mask, type: ColumnType, key: SharedKey, context: ItemContext): Items {
  const fakes = fakesOf(mask, type, key, context);
  // Numbers match by chance, and the values inside JSON are collected one by one.
  if (mask.kind === 'json' || type.family === 'integer' || type.family === 'number') return fakes;
  return (originals, about) => {
    for (const original of originals) context.collect(mask.kind, original);
    return fakes(originals, about);
  };
}

function fakesOf(mask: Mask, type: ColumnType, key: SharedKey, context: ItemContext): Items {
  const { maskKey, settings } = context;
  const digest = (kind: string) => digestWith(deriveKey(maskKey, `fake:${kind}`));
  const own = { settings, room: key.room, digest };
  switch (mask.kind) {
    case 'identifier':
      return identifiers(type, key, own, deriveKey(maskKey, `key:${key.name}`));
    case 'amount':
      return each(amountFake(digest('amount'), largestAmount(type)));
    case 'date_of_birth':
      return each(birthFake(digest('date_of_birth')));
    case 'date': {
      const moves = digest('date');
      return each((original, about) =>
        moveDate(original, daysToMove(moves(about === null ? `v:${original}` : `p:${about}`, 0))),
      );
    }
    case 'json':
      return each(jsonOf(mask.paths, digest, context));
    case 'blank':
      throw new MaskError('a blank has no fake');
    case 'name':
    case 'email':
    case 'phone':
    case 'address':
    case 'company':
    case 'card':
    case 'iban':
    case 'ip':
    case 'url':
    case 'free_text': {
      const fake = textFake(mask, own);
      const { ignoreCase } = key;
      return each((original, about) => {
        // Only spaces: nothing to replace, and it stays empty (FR-MSK-07).
        if (original.trim() === '') return original;
        return fake(ignoreCase ? original.toLowerCase() : original, about);
      });
    }
  }
}

function identifiers(
  type: ColumnType,
  key: SharedKey,
  context: FakeContext,
  secret: Buffer,
): Items {
  const { bits, ignoreCase, ignoreEnd, room } = key;
  if (type.family === 'integer') {
    const remap = numberPermutation(secret, bits);
    const start = 2 ** bits;
    return (originals) =>
      Array.from(remap(Float64Array.from(originals, Number)), (value) => String(start + value));
  }
  if (type.family === 'uuid') {
    const remap = uuidPermutation(secret);
    return (originals) => {
      const bytes = Buffer.from(originals.join('').replaceAll('-', ''), 'hex');
      if (bytes.length !== 16 * originals.length) throw new MaskError('a UUID has an unknown form');
      const fakes = remap(bytes);
      return originals.map((_, i) => writeUuid(fakes.subarray(16 * i, 16 * i + 16)));
    };
  }
  const digest = digestWith(secret);
  if (type.family === 'network') return each((original) => hardwareAddress(type, digest, original));
  const fake = textFake({ kind: 'identifier' }, { ...context, room, digest: () => digest });
  return each((original) => {
    if (original === '') return original;
    const end = ignoreEnd ? original.trimEnd() : original;
    return end === '' ? original : fake(ignoreCase ? end.toLowerCase() : end, null);
  });
}

function writeUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** 02 at the start means "given by hand": no maker of network cards uses it. */
const hardwareAddress = ({ base }: ColumnType, digest: Digest, original: string): string =>
  notItself(original, (attempt) =>
    ['02', ...(digest(original, attempt).toString('hex').match(/../g) ?? [])]
      .slice(0, base === 'macaddr8' ? 8 : 6)
      .join(':'),
  );

function jsonOf(
  paths: ReadonlyMap<string, PathRule>,
  digest: FakeContext['digest'],
  { maskKey, settings, common, losses, collect }: ItemContext,
): (original: string) => Cell {
  const own = { settings, room: Infinity, digest };
  const text = textFake({ kind: 'free_text' }, own);
  const neutral = (original: string) => (original.trim() === '' ? original : text(original, null));
  const amount = amountFake(digest('amount'));
  const born = birthFake(digest('date_of_birth'));
  const secret = deriveKey(maskKey, 'key:json');
  const remap = numberPermutation(secret, 52);
  const codes = textFake({ kind: 'identifier' }, { ...own, digest: () => digestWith(secret) });

  const fakes = new Map<string, (original: string, isNumber: boolean) => string>();
  for (const [path, rule] of paths) {
    if (rule.do === 'mask') fakes.set(path, fakeAt(rule.mask));
  }

  /** A value that isn't what the reviewer expected is masked by its type. */
  function fakeAt(mask: PathMask): (original: string, isNumber: boolean) => string {
    switch (mask.kind) {
      case 'amount':
        return (original, isNumber) =>
          isNumber || isDecimal(original) ? amount(original) : neutral(original);
      case 'date_of_birth':
        return (original, isNumber) => {
          if (isNumber) return amount(original);
          return /^\d{4}-\d\d-\d\d/.test(original) ? born(original) : neutral(original);
        };
      case 'identifier':
        return (original, isNumber) => {
          if (!isNumber) return codes(original, null);
          const id = /^\d{1,16}$/.test(original) ? Number(original) : NaN;
          return id < 2 ** 52
            ? String(2 ** 52 + (remap(Float64Array.of(id))[0] ?? 0))
            : amount(original);
        };
      case 'name':
      case 'email':
      case 'phone':
      case 'address':
      case 'company':
      case 'card':
      case 'iban':
      case 'ip':
      case 'url':
      case 'free_text': {
        const fake = textFake(mask, own);
        return (original, isNumber) => (isNumber ? amount(original) : fake(original, null));
      }
    }
  }

  return jsonFake(
    paths,
    common,
    {
      text: (original) => {
        collect('free_text', original);
        return neutral(original);
      },
      amount,
      at: (path, original, isNumber) => {
        const fake = fakes.get(path);
        const rule = paths.get(path);
        if (!fake || rule?.do !== 'mask') throw new MaskError('a path of JSON has no fake');
        if (!isNumber) collect(rule.mask.kind, original);
        return { text: fake(original, isNumber), isNumber };
      },
    },
    losses,
  );
}

const isDecimal = (text: string) => /^-?\d{1,30}(\.\d{1,30})?$/.test(text);
