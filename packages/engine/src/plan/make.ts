import { hkdfSync } from 'node:crypto';

import { checkKeyRanges, tryFakes } from './checks.ts';
import { structureOfCopy } from './definitions.ts';
import { checkRepeats, prepareMasks } from './masks.ts';
import { count, linkName, nameOf, prepareSlice, sameTable } from './prepare.ts';
import type { Note, PreparedSlice, SliceRules } from './prepare.ts';
import { SourceRows } from '../copy/rows.ts';
import { deriveKey } from '../mask/index.ts';
import type { MaskSettings, TableToMask } from '../mask/index.ts';
import { chooseRows, SliceTooLargeError } from '../slice/index.ts';
import type { LinkMode, ResolvedLink, Slice, SliceGraph, SliceLimits } from '../slice/index.ts';
import { readStructure, withOtherSessions } from '../structure/index.ts';
import type {
  LeftOut,
  LeftOutObject,
  MoreSessions,
  SourceSession,
  Structure,
  Table,
  TableName,
} from '../structure/index.ts';

/** Why a table is in the slice. The last two say why it is not. */
export type Reason = 'root' | 'follows' | 'needed' | 'whole' | 'nothing_needed' | 'not_copied';

export interface PlannedTable extends TableName {
  rows: number;
  /** From the source's statistics, so it can be old. */
  estimate: number;
  reason: Reason;
  /** The links that brought its rows, the largest first. */
  through: string[];
}

export interface PlannedLink {
  child: TableName;
  parent: TableName;
  childColumns: readonly string[];
  parentColumns: readonly string[];
  onlyWhen: { column: string; equals: string } | null;
  mode: LinkMode;
  /** A reviewer chose the mode. */
  chosen: boolean;
  /** Rows it brought into the slice first. */
  added: number;
  /** For soft and cut links: kept rows with a value, and how many of those become empty. */
  filled: number;
  emptied: number;
}

/** What our database stores and the interface shows (LLD 3 §5). */
export interface Plan {
  dataAsOf: string;
  root: TableName;
  share: number;
  rows: number;
  /** About how much room the copy needs, from the size of the tables. */
  bytes: number;
  /** A refresh can't work until each of these is solved. */
  problems: Note[];
  warnings: Note[];
  /** Empty if the slice was too large or the root table can't be used. */
  tables: PlannedTable[];
  links: PlannedLink[];
  mostRowsThrough: string | null;
  /** What a copy won't have of the structure: waiting for a decision, or never copied. */
  leftOut: LeftOutObject[];
}

export const DEFAULT_LIMITS: SliceLimits = {
  rows: 50_000_000,
  keys: 20_000_000,
  wholeTable: 10_000,
};

/** The numbers that decide which rows are picked (BR-25) and how keys are stored. */
export function pickSeeds(maskKey: Buffer): { choice: bigint; hash: number } {
  const key = deriveKey(maskKey, 'pick');
  const part = (label: string) => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), label, 8));
  return { choice: part('rows').readBigInt64BE(), hash: part('sets').readUInt32BE() };
}

export interface ChosenSlice {
  slice: Slice;
  /** Always-included keys that aren't in the root table. */
  missing: number;
}

/**
 * Chooses every row of the slice, inside the snapshot of this session (LLD 3 §3). `others` see the
 * same snapshot, and ask some of the questions.
 */
export async function chooseSlice(
  session: SourceSession,
  { graph, tables }: PreparedSlice,
  rules: Pick<SliceRules, 'share' | 'alwaysInclude'>,
  maskKey: Buffer,
  limits: SliceLimits,
  others: readonly SourceSession[] = [],
): Promise<ChosenSlice> {
  const seeds = pickSeeds(maskKey);
  const choice = { share: rules.share, seed: seeds.choice };
  const reader = new SourceRows(session, tables, choice, others);
  const alwaysInclude = await reader.findRows(graph.root, rules.alwaysInclude);
  const slice = await chooseRows(graph, reader, { limits, alwaysInclude, hashSeed: seeds.hash });
  return { slice, missing: rules.alwaysInclude.length - alwaysInclude.length };
}

export interface PlanOptions {
  maskKey: Buffer;
  /** Language of the fakes, and the country of phone numbers. */
  settings: MaskSettings;
  limits?: Partial<SliceLimits>;
  /** More connections to choose rows with. Without it, only the session's own. */
  more?: MoreSessions;
}

/** Counts a slice by really choosing it. Nothing is copied (FR-SLC-07). */
export const makePlan = async (
  session: SourceSession,
  rules: SliceRules,
  options: PlanOptions,
): Promise<Plan> => (await planCopy(session, rules, options)).plan;

/** A plan with what a refresh needs to carry it out. */
export interface PlannedCopy {
  plan: Plan;
  /** Null if the slice was too large or the root table can't be used. */
  ready: {
    structure: Structure;
    leftOut: LeftOut;
    prepared: PreparedSlice;
    masks: readonly TableToMask[];
    slice: Slice;
  } | null;
}

export async function planCopy(
  session: SourceSession,
  rules: SliceRules,
  options: PlanOptions,
): Promise<PlannedCopy> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const { structure, leftOut } = structureOfCopy(
    await readStructure(session),
    rules.objects,
    deriveKey(options.maskKey, 'definition'),
  );
  const plan: Plan = {
    dataAsOf: await timeOf(session),
    root: rules.root,
    share: rules.share,
    rows: 0,
    bytes: 0,
    problems: [],
    warnings: [],
    tables: [],
    links: [],
    mostRowsThrough: null,
    leftOut: leftOut.report,
  };
  const prepared = prepareSlice(structure, rules);
  if ('code' in prepared) return { plan: { ...plan, problems: [prepared] }, ready: null };
  const { graph, tables, problems, warnings } = prepared;

  const masks = prepareMasks(prepared, structure, rules, leftOut);
  const tried = await tryFakes(session, prepared, structure, masks.tables, options);
  problems.push(...masks.problems, ...tried.problems);
  warnings.push(...masks.warnings, ...tried.warnings);
  const reader = new SourceRows(session, tables, { share: rules.share, seed: 0n });
  problems.push(...(await checkKeyRanges(reader, prepared, masks.tables)));

  let chosen: ChosenSlice;
  try {
    const { more } = options;
    chosen = more
      ? await withOtherSessions(session, more, (others) =>
          chooseSlice(session, prepared, rules, options.maskKey, limits, others),
        )
      : await chooseSlice(session, prepared, rules, options.maskKey, limits);
  } catch (error) {
    if (!(error instanceof SliceTooLargeError)) throw error;
    const link = error.link === null ? undefined : graph.links[error.link];
    const through = link ? nameIn(tables, link) : null;
    problems.push({
      code: error.limit === 'rows' ? 'too_many_rows' : 'too_many_keys',
      message:
        `The slice has more than ${count(error.most)} rows` +
        (error.limit === 'rows' ? ', your limit.' : ', the most this server can hold in memory.') +
        (through === null ? '' : ` Most came through ${through}.`),
    });
    return { plan: { ...plan, problems, warnings, mostRowsThrough: through }, ready: null };
  }

  const { slice, missing } = chosen;
  if (missing > 0) {
    warnings.push({
      code: 'always_include_missing',
      message: `${count(missing)} of the rows to always include aren't in ${nameOf(rules.root)}.`,
    });
  }
  const repeats = checkRepeats(
    tables,
    masks.tables,
    slice.kept.map(({ size }) => size),
  );
  problems.push(...repeats.problems);
  warnings.push(...repeats.warnings);
  const planned = describeTables(graph, tables, slice);
  for (const table of planned) {
    const position = tables.findIndex((one) => sameTable(one, table));
    if (graph.connected[position] || table.reason === 'whole' || table.reason === 'not_copied') {
      continue;
    }
    warnings.push({
      code: 'no_path',
      message: `${nameOf(table)} has no path from ${nameOf(rules.root)} and more than ${count(limits.wholeTable)} rows. Only rows that others need are taken.`,
    });
  }
  const complete: Plan = {
    ...plan,
    rows: planned.reduce((sum, { rows }) => sum + rows, 0),
    bytes: sizeOf(tables, slice),
    problems,
    warnings,
    tables: planned,
    links: graph.links.flatMap((link, index): PlannedLink[] => {
      const child = tables[link.child];
      const parent = tables[link.parent];
      const counts = slice.links[index];
      if (!child || !parent || !counts) return [];
      return [
        {
          child: { schema: child.schema, name: child.name },
          parent: { schema: parent.schema, name: parent.name },
          childColumns: link.childColumns,
          parentColumns: link.parentColumns,
          onlyWhen: link.onlyWhen,
          mode: link.mode,
          chosen: link.broken === null && link.chosenMode !== null,
          ...counts,
        },
      ];
    }),
    mostRowsThrough: largest(graph, tables, slice),
  };
  return { plan: complete, ready: { structure, leftOut, prepared, masks: masks.tables, slice } };
}

/** Every database has the catalogs, whatever is in it. */
const EMPTY_DATABASE = 8_000_000;
/** Rows, their indexes and what PostgreSQL needs while it builds them. */
const WITH_INDEXES = 2;

/** An estimate: rows of the slice are taken to be as large as the others of their table. */
function sizeOf(tables: readonly Table[], { kept }: Slice): number {
  const rows = tables.reduce((sum, { rowEstimate, sizeBytes }, index) => {
    const count = kept[index]?.size ?? 0;
    return sum + (count * sizeBytes) / Math.max(1, rowEstimate, count);
  }, 0);
  return Math.round(EMPTY_DATABASE + WITH_INDEXES * rows);
}

async function timeOf({ client }: SourceSession): Promise<string> {
  const { rows } = await client.query<{ now: string }>(
    // What a replica shows is as old as the last change that reached it (BR-40).
    `SELECT to_char(coalesce(CASE WHEN pg_is_in_recovery() THEN pg_last_xact_replay_timestamp() END,
                             now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS now`,
  );
  return rows[0]?.now ?? '';
}

const nameIn = (tables: readonly Table[], link: ResolvedLink): string => {
  const unknown = { schema: '', name: '' };
  return linkName({
    child: tables[link.child] ?? unknown,
    parent: tables[link.parent] ?? unknown,
    childColumns: [...link.childColumns],
    onlyWhen: link.onlyWhen,
  });
};

function describeTables(graph: SliceGraph, tables: readonly Table[], slice: Slice): PlannedTable[] {
  return tables.map((table, index): PlannedTable => {
    const bringers = graph.links
      .map((link, i) => {
        const isFollow = link.mode === 'follow' && link.child === index;
        const isNeeded =
          (link.mode === 'follow' || link.mode === 'required') && link.parent === index;
        return { link, isFollow, isNeeded, added: slice.links[i]?.added ?? 0 };
      })
      .filter(({ isFollow, isNeeded, added }) => (isFollow || isNeeded) && added > 0)
      .sort((a, b) => b.added - a.added);
    const follows = bringers.filter(({ isFollow }) => isFollow);
    const rows = slice.kept[index]?.size ?? 0;
    const reason = ((): Reason => {
      if (index === graph.root) return 'root';
      if (table.problem !== null) return 'not_copied';
      if (slice.takenWhole[index]) return 'whole';
      if (graph.reached[index]) return 'follows';
      return rows > 0 ? 'needed' : 'nothing_needed';
    })();
    const through = reason === 'follows' ? follows : reason === 'needed' ? bringers : [];
    return {
      schema: table.schema,
      name: table.name,
      rows,
      estimate: table.rowEstimate,
      reason,
      through: through.map(({ link }) => nameIn(tables, link)),
    };
  });
}

function largest(graph: SliceGraph, tables: readonly Table[], slice: Slice): string | null {
  const best = graph.links
    .map((link, index) => ({ link, added: slice.links[index]?.added ?? 0 }))
    .reduce<{ link: ResolvedLink; added: number } | null>(
      (top, one) => (one.added > (top?.added ?? 0) ? one : top),
      null,
    );
  return best ? nameIn(tables, best.link) : null;
}
