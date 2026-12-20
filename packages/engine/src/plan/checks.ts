import { count, sameTable } from './prepare.ts';
import type { Note, PreparedSlice } from './prepare.ts';
import type { SourceRows } from '../copy/rows.ts';
import { blankOf, MaskError, masksFor, maskTable } from '../mask/index.ts';
import type { MaskedColumn, MaskSettings, TableToMask } from '../mask/index.ts';
import { quoteIdent, sql, typeName, writtenByPostgres } from '../sql/index.ts';
import type { Check, Column, SourceSession, Structure } from '../structure/index.ts';

/** Keys that can't be remapped, because they are outside the range of ADR-006. */
export async function checkKeyRanges(
  reader: SourceRows,
  { tables, graph }: Pick<PreparedSlice, 'tables' | 'graph'>,
  masks: readonly TableToMask[],
): Promise<Note[]> {
  const problems: Note[] = [];
  for (const [index, { label, columns }] of masks.entries()) {
    const table = tables[index];
    if (!table || table.problem !== null) continue;
    for (const { name, type, treatment } of columns) {
      if (treatment.do !== 'mask' || treatment.mask.kind !== 'identifier') continue;
      if (type.family !== 'integer') continue;
      // Its values are all in the column it points at, which is checked too.
      const isCopy = graph.links.some(
        (link) =>
          link.child === index &&
          link.parent !== index &&
          link.enforced &&
          link.broken === null &&
          link.mode !== 'cut' &&
          link.childColumns.includes(name),
      );
      if (isCopy) continue;
      const most = 2 ** treatment.key.bits - 1;
      if (!(await reader.isOutside(index, name, most))) continue;
      problems.push({
        code: 'key_out_of_range',
        message: `${label}.${name} has numbers below 0 or above ${count(most)}, which can't be remapped. Keep it, with every column linked to it.`,
      });
    }
  }
  return problems;
}

const SAMPLES = 100;

/**
 * Tries the fakes of invented values on the rules of a column: its domain, and checks that
 * PostgreSQL's own functions decide (LLD 4 §3). It runs in the source, which only sees fakes.
 */
export async function tryFakes(
  session: SourceSession,
  { tables }: Pick<PreparedSlice, 'tables'>,
  { checks }: Pick<Structure, 'checks'>,
  masks: readonly TableToMask[],
  { maskKey, settings }: { maskKey: Buffer; settings: MaskSettings },
): Promise<{ problems: Note[]; warnings: Note[] }> {
  const problems: Note[] = [];
  const warnings: Note[] = [];
  for (const [index, { label, columns }] of masks.entries()) {
    const table = tables[index];
    if (!table || table.problem !== null) continue;
    const rules = checks.filter((check) =>
      sameTable({ schema: check.schema, name: check.table }, table),
    );
    const changed = new Set(
      columns.filter(({ treatment }) => treatment.do !== 'keep').map(({ name }) => name),
    );
    for (const check of rules) {
      if (canTry(check) || !check.columns.some((name) => changed.has(name))) continue;
      warnings.push({
        code: 'check_not_tried',
        message: `${label}: the check ${check.name} ${check.expression === null ? 'calls a function we don’t run' : 'is about several columns'}, so it wasn’t tried. The refresh fails if a row breaks it.`,
      });
    }
    for (const masked of columns) {
      const column = table.columns.find(({ name }) => name === masked.name);
      const tried = trySamples(masked, maskKey, settings);
      if (!column || !tried) continue;
      const own = rules.filter((check) => canTry(check) && check.columns[0] === masked.name);
      for (const check of [null, ...own]) {
        if (check === null && !hasOwnType(column)) continue;
        const refused = await refusedBy(session, column, check, tried);
        const rule = check === null ? `the type ${column.typeName}` : `the check ${check.name}`;
        if (refused === null) {
          warnings.push({
            code: 'check_not_tried',
            message: `${label}.${masked.name}: ${rule} couldn't be tried. The refresh fails if a value breaks it.`,
          });
        } else if (refused) {
          const what = treatmentIsBlank(masked) ? 'A blank' : 'Some fakes';
          problems.push({
            code: 'check_fails',
            message: `${label}.${masked.name}: ${what} would break ${rule}. Choose another kind, or keep it.`,
          });
        }
      }
    }
  }
  return { problems, warnings };
}

const canTry = ({ columns, expression }: Check) => columns.length === 1 && expression !== null;
const hasOwnType = ({ typeName: name }: Column) => name.includes('.') || name.startsWith('"');
const treatmentIsBlank = ({ treatment }: MaskedColumn) =>
  treatment.do === 'leave_out' || (treatment.do === 'mask' && treatment.mask.kind === 'blank');

interface Tried {
  /** Null where the fake doesn't depend on the original, so that it has to pass in any case. */
  originals: string[] | null;
  fakes: string[];
}

/** Nothing if the decision can't work at all, which is a problem of its own already. */
function trySamples(masked: MaskedColumn, maskKey: Buffer, settings: MaskSettings): Tried | null {
  const { treatment, type } = masked;
  if (treatment.do === 'mask' && !masksFor(type).includes(treatment.mask.kind)) return null;
  try {
    return samplesOf(masked, maskKey, settings);
  } catch (error) {
    if (error instanceof MaskError) return null;
    throw error;
  }
}

function samplesOf(masked: MaskedColumn, maskKey: Buffer, settings: MaskSettings): Tried | null {
  if (masked.treatment.do === 'keep') return null;
  if (treatmentIsBlank(masked)) {
    const blank = blankOf(masked)?.(0);
    return blank === null || blank === undefined ? null : { originals: null, fakes: [blank] };
  }
  const { type, treatment } = masked;
  const originals = Array.from({ length: SAMPLES }, (_, i) => {
    const value = inventedValue(masked, i);
    if (type.array) return `{"${value.replaceAll('"', '\\"')}"}`;
    return type.range ? (type.multirange ? `{[${value},)}` : `[${value},)`) : value;
  });
  // Alone, without the columns it may be based on: those change which fake, not how it looks.
  const table: TableToMask = {
    label: '',
    columns: [
      treatment.do === 'mask'
        ? { ...masked, treatment: { ...treatment, mask: { ...treatment.mask, basedOn: null } } }
        : masked,
    ],
    about: null,
    basedOn: new Map(),
  };
  const fakes = maskTable(table, maskKey, settings, new Map())
    .apply(originals.map((original) => [original]))
    .flatMap(([fake]) => fake ?? []);
  const follows =
    treatment.do === 'mask' && ['amount', 'date', 'date_of_birth'].includes(treatment.mask.kind);
  return { originals: follows ? originals : null, fakes };
}

/** Of the right type, and about nobody. */
function inventedValue({ type, treatment }: MaskedColumn, i: number): string {
  switch (type.family) {
    case 'integer':
      return String(1 + (type.base === 'int2' ? i : i * i));
    case 'number': {
      const { modifier } = type;
      const digits = modifier < 4 ? 9 : ((modifier - 4) >> 16) & 0xffff;
      const scale = modifier < 4 ? 2 : (modifier - 4) & 0x7ff;
      // As many digits before the point as the column has, from one up.
      const whole = digits > scale ? String(1 + i * i).slice(0, digits - scale) : '0';
      return scale > 0 && scale <= digits ? `${whole}.${'5'.repeat(scale)}` : whole;
    }
    case 'date':
      return `${1930 + i}-06-15${type.base === 'date' ? '' : ' 12:00:00'}`;
    case 'uuid':
      return `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    case 'json':
      return JSON.stringify({ sample: i });
    case 'network':
      if (type.base === 'macaddr') return `02:00:00:00:00:${(16 + i).toString(16)}`;
      if (type.base === 'macaddr8') return `02:00:00:00:00:00:00:${(16 + i).toString(16)}`;
      return `10.0.0.${i}`;
    // Only text gets here with a fake. The others can only be blank.
    case 'text':
    case 'binary':
    case 'boolean':
    case 'document':
    case 'enum':
    case 'geometry':
    case 'other':
    case 'time': {
      const room = treatment.do === 'mask' ? treatment.key.room : Infinity;
      const kind = treatment.do === 'mask' ? treatment.mask.kind : null;
      const text =
        kind === 'phone'
          ? `06000000${String(i).padStart(2, '0')}`
          : `Sample ${i} ${'text '.repeat(i % 12)}`;
      return text.trim().slice(0, room);
    }
  }
}

/** Whether the rule refuses a fake that it should accept. Null if it couldn't be tried. */
async function refusedBy(
  { client }: SourceSession,
  column: Column,
  check: Check | null,
  { originals, fakes }: Tried,
): Promise<boolean | null> {
  const type = typeName(column.typeName);
  const refuses = async (values: readonly string[]): Promise<boolean[]> => {
    const passed = sql`unnest($1::text[])`;
    const condition = check?.expression ? writtenByPostgres(check.expression) : sql`true`;
    const { rows } = await client.query<{ refused: boolean[] }>(
      sql`SELECT array_agg(${condition} IS FALSE) AS refused
          FROM (SELECT (${passed})::${type} AS ${quoteIdent(column.name)}) sample`,
      [values],
    );
    return rows[0]?.refused ?? [];
  };
  await client.query('SAVEPOINT fakes');
  try {
    const before = originals ? await refuses(originals) : [];
    const after = await refuses(fakes);
    // A price of 900 in a column up to 100 says nothing: only values that pass count.
    return after.some((refused, i) => refused && before[i] !== true);
  } catch (error) {
    const code = String((error as { code?: unknown }).code);
    // Classes 22 and 23: the type itself refuses the value.
    if (/^2[23]/.test(code)) return originals ? null : true;
    if (/^[0-9A-Z]{5}$/.test(code) && !/^(08|57|58|XX)/.test(code)) return null;
    throw error;
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT fakes').catch(() => undefined);
  }
}
