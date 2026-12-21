import { KIND_WORDS, kindsInText, suggest } from './detect/index.ts';
import type { Suggestion } from './detect/index.ts';
import { pathsToReview } from './mask/index.ts';
import type { MaskSettings, PathToReview } from './mask/index.ts';
import { definitionPrint } from './plan/definitions.ts';
import { exampleFakes } from './plan/examples.ts';
import { readStructure, sampleColumn } from './structure/index.ts';
import type {
  Column,
  Link,
  NotCopied,
  SourceSession,
  Structure,
  Table,
} from './structure/index.ts';

export interface DiscoveredColumn extends Column {
  suggestion: Suggestion;
  /** Null: not JSON, or JSON whose keys are data. */
  jsonPaths: PathToReview[] | null;
  /** How each kind of fake looks here. Made without the column's values (ADR-027). */
  examples: ReturnType<typeof exampleFakes>;
}

export interface DiscoveredTable extends Omit<Table, 'columns'> {
  columns: DiscoveredColumn[];
}

/** A definition that looks like it holds personal data. Its text isn't here, on purpose. */
export interface SuspiciousObject {
  kind: string;
  identity: string;
  reason: string;
  /** Keyed, so it can't be used to guess the text. Changes when the definition changes. */
  fingerprint: Buffer;
}

/** Everything our database may know about a source: names, counts and reasons, never a value. */
export interface Discovery {
  version: number;
  tables: DiscoveredTable[];
  links: Link[];
  notCopied: NotCopied[];
  objects: SuspiciousObject[];
}

export interface DiscoverOptions {
  fingerprintKey: Buffer;
  /** `YYYY-MM-DD` */
  today: string;
  /** Language and country of the examples. */
  settings?: MaskSettings;
}

/** Reads the structure, samples each column and suggests what it holds (LLD 2 §2 to §5). */
export async function discover(
  session: SourceSession,
  { fingerprintKey, today, settings = { language: 'en', country: null } }: DiscoverOptions,
): Promise<Discovery> {
  const structure = await readStructure(session);
  const keys = keyColumns(structure);

  const tables: DiscoveredTable[] = [];
  for (const table of structure.tables) {
    const columns: DiscoveredColumn[] = [];
    for (const column of table.columns) {
      // One column at a time: its values are gone before the next one is read.
      const { values, problem } =
        table.problem === null
          ? await sampleColumn(session, table, column)
          : { values: [], problem: null };
      const suggestion = suggest({
        table: table.name,
        column: column.name,
        type: column.type,
        inKey: keys.has(keyName(table.schema, table.name, column.name)),
        values,
        today,
      });
      if (problem !== null) suggestion.reason += `; ${problem}`;
      const jsonPaths = suggestion.kind === 'json' ? pathsToReview(values) : null;
      columns.push({
        ...column,
        suggestion,
        jsonPaths,
        examples: exampleFakes({ ...column, suggestion }, settings),
      });
    }
    tables.push({ ...table, columns });
  }

  return {
    version: structure.version,
    tables,
    links: structure.links,
    notCopied: structure.notCopied,
    objects: structure.definitions.flatMap(({ kind, identity, text }) => {
      const kinds = kindsInText(text);
      if (kinds.length === 0) return [];
      return {
        kind,
        identity,
        reason: `Contains something that looks like ${kinds.map((k) => KIND_WORDS[k]).join(', ')}`,
        fingerprint: definitionPrint(fingerprintKey, text),
      };
    }),
  };
}

const keyName = (...names: string[]) => JSON.stringify(names);

/** Columns of primary keys, and both sides of every link. */
function keyColumns({ tables, links }: Structure): ReadonlySet<string> {
  return new Set([
    ...tables.flatMap((t) => t.keyColumns.map((name) => keyName(t.schema, t.name, name))),
    ...links.flatMap(({ child, parent, childColumns, parentColumns }) => [
      ...childColumns.map((name) => keyName(child.schema, child.name, name)),
      ...parentColumns.map((name) => keyName(parent.schema, parent.name, name)),
    ]),
  ]);
}
