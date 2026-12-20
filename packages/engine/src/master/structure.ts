import { chooseEntries } from './archive.ts';
import { rewrite } from './rewrite.ts';
import { labelOf } from './script.ts';
import type { Step } from './script.ts';
import { readStatements } from './statements.ts';
import { dumpStructure, listArchive, readArchive } from './tools.ts';
import type { Tools } from './tools.ts';
import { nameKey } from '../structure/index.ts';
import type { LeftOut, LeftOutObject, SourceAddress, Structure } from '../structure/index.ts';

/** The SQL that builds an empty copy, one statement at a time. Held in memory only. */
export interface StructureScript {
  /** Schemas, types, functions and tables: before the rows. */
  before: Step[];
  /** Keys, indexes, links and triggers: after them. */
  after: Step[];
  /**
   * Row-level security that applies to the owner too. After the leak check: before it, rows would
   * be hidden from us.
   */
  last: Step[];
  /** Kinds of object that only `pg_dump` told us about. */
  refused: LeftOutObject[];
}

/**
 * Asks PostgreSQL's own tools for the structure and takes out everything a copy may not have
 * (ADR-009, ADR-023). `snapshot` is the one the rows are read from.
 */
export async function readStructureScript(
  tools: Tools,
  address: SourceAddress,
  snapshot: string,
  structure: Pick<Structure, 'objects'>,
  leftOut: LeftOut,
): Promise<StructureScript> {
  const archive = await dumpStructure(tools, address, snapshot);
  const { names, relations } = structure.objects;
  const { ids, refused } = chooseEntries(await listArchive(tools, archive), leftOut, names);
  const gone = new Set(
    [...relations]
      .filter(([oid]) => leftOut.isRemoved('pg_class', oid))
      .map(([, { schema, name }]) => nameKey(schema, name)),
  );
  const isGone = (schema: string, name: string) => gone.has(nameKey(schema, name));
  const read = async (section: 'pre-data' | 'post-data') =>
    readStatements(await readArchive(tools, archive, section, ids)).flatMap((statement) => {
      const sql = rewrite(statement, { leftOut, isGone });
      return sql === null ? [] : [{ sql, label: labelOf(statement) }];
    });
  const before = await read('pre-data');
  const after = await read('post-data');
  const isLast = ({ sql }: Step) => /\sFORCE ROW LEVEL SECURITY\s*;?\s*$/.test(sql);
  return {
    before: before.filter((step) => !isLast(step)),
    after: after.filter((step) => !isLast(step)),
    last: [...before, ...after].filter(isLast),
    refused,
  };
}
