import type pg from 'pg';

import type { Fingerprints } from './fingerprints.ts';
import { checkLinks, checkObjects } from './objects.ts';
import { Findings, LIMITS } from './report.ts';
import type { LeakReport } from './report.ts';
import { checkOf, computedCheck, MasterSearch } from './search.ts';
import type { ColumnToCheck } from './search.ts';
import type { CopiedTable } from '../copy/table.ts';
import { kindsInText } from '../detect/index.ts';
import { deriveKey } from '../mask/index.ts';
import { columnId, definitionPrint, nameOf } from '../plan/index.ts';
import type { PreparedSlice, SliceRules } from '../plan/index.ts';
import type { TableToMask } from '../mask/index.ts';
import { nameKey, readFilledViews, readStructure } from '../structure/index.ts';
import type { LeftOut, LeftOutObject, Structure } from '../structure/index.ts';

export { Fingerprints, TooManyOriginalsError } from './fingerprints.ts';
export type { Collected } from './fingerprints.ts';
export type { Finding, FindingKind, LeakReport } from './report.ts';

/** What the master should be, to compare with what it is. */
export interface MasterToCheck {
  version: number;
  prepared: Pick<PreparedSlice, 'tables'>;
  masks: readonly TableToMask[];
  rules: Pick<SliceRules, 'columns' | 'objects'>;
  maskKey: Buffer;
  /** By table, in the order of the masks. */
  chosen: readonly number[];
  copied: ReadonlyMap<number, CopiedTable>;
  originals: Fingerprints;
  structureLeftOut: Pick<LeftOut, 'missingTables'>;
  /** For the report. */
  leftOut: readonly LeftOutObject[];
  signal?: AbortSignal | undefined;
}

/**
 * The leak check (ADR-010, LLD 5 §2). It reads the finished master as any owner of a copy could,
 * and trusts nothing the steps before it said. Nobody can connect before it passes (FR-CHK-01).
 */
export async function checkMaster(client: pg.Client, input: MasterToCheck): Promise<LeakReport> {
  const { prepared, masks, rules, originals, chosen, copied } = input;
  const findings = new Findings();
  const notes: string[] = [];
  await checkObjects(client, findings);
  await checkLinks(client, findings);
  const found = await readStructure({ client, version: input.version });
  checkDefinitions(found, input, findings, notes);

  const search = new MasterSearch(client, originals, findings, input.signal);
  const columns = { masked: 0, kept: 0, leftOut: 0, computed: 0 };
  const jsonLosses: LeakReport['jsonLosses'] = [];
  const expected = new Set<string>();
  for (const [index, table] of prepared.tables.entries()) {
    if (input.structureLeftOut.missingTables.has(nameKey(table.schema, table.name))) continue;
    const label = nameOf(table);
    expected.add(nameKey(table.schema, table.name));
    const mask = masks[index];
    const checks = table.columns.flatMap((column): ColumnToCheck[] => {
      if (column.absent) return [];
      const own = mask?.columns.find(({ name }) => name === column.name);
      if (!own) {
        columns.computed += 1;
        return [computedCheck(column.name, column.type.family, column.type.array)];
      }
      const { treatment } = own;
      if (treatment.do === 'keep') columns.kept += 1;
      else if (treatment.do === 'mask') columns.masked += 1;
      else columns.leftOut += 1;
      const rule = rules.columns.get(columnId(table.schema, table.name, column.name));
      return [checkOf(own, column.typeName, rule)];
    });
    const rows = await search.table(table, !table.partitioned, checks);
    // C5. A table that can't be copied has no rows at all.
    const wanted = table.problem === null ? (chosen[index] ?? 0) : 0;
    const written = copied.get(index)?.rows ?? 0;
    if (rows !== wanted || written !== wanted) {
      const message = `${wanted} rows were chosen, ${written} written and ${rows} found.`;
      findings.add('rows', label, message, Math.max(1, Math.abs(rows - wanted)));
    }
    for (const [column, { values, keys }] of copied.get(index)?.losses ?? []) {
      if (values + keys > 0) jsonLosses.push({ place: `${label}.${column}`, values, keys });
    }
  }
  for (const view of await readFilledViews(client)) {
    const checks = view.columns.map(({ name, type }) =>
      computedCheck(name, type.family, type.array),
    );
    await search.table(view, false, checks);
  }
  for (const table of found.tables) {
    if (expected.has(nameKey(table.schema, table.name))) continue;
    findings.add('object', nameOf(table), 'This table isn’t in the source.');
  }

  const list = findings.list;
  return {
    passed: list.length === 0,
    findings: list,
    columns,
    rows: search.rows,
    values: search.values,
    originals: originals.collected,
    allowed: [...search.allowed].map(([place, count]) => ({ place, count })),
    notes,
    jsonLosses,
    emptiedLinks: masks.flatMap(({ label }, index) => {
      const count = copied.get(index)?.emptied ?? 0;
      return count > 0 ? [{ table: label, count }] : [];
    }),
    leftOut: [...input.leftOut],
    limits: LIMITS,
  };
}

/**
 * Definitions are read again from the master. Each one that a detector matches must be exactly a
 * text that a person kept (BR-14), and none may hold an original.
 */
function checkDefinitions(
  { definitions }: Pick<Structure, 'definitions'>,
  { rules, maskKey, originals }: MasterToCheck,
  findings: Findings,
  notes: string[],
): void {
  const key = deriveKey(maskKey, 'definition');
  const kept = new Set(
    [...rules.objects.values()]
      .filter(({ keep }) => keep)
      .map(({ forPrint }) => forPrint.toString('hex')),
  );
  for (const { kind, identity, text } of definitions) {
    if (kept.has(definitionPrint(key, text).toString('hex'))) continue;
    const place = `${kind} ${identity}`;
    if (kindsInText(text).length > 0) {
      findings.add('definition', place, 'Its text looks personal, and nobody decided to keep it.');
    }
    const hit = originals.find(text);
    if (hit.other) findings.add('definition', place, 'Its text has an original value.');
    else if (hit.name) {
      notes.push(`${place} has words that are also a name or an address in the data.`);
    }
  }
}
