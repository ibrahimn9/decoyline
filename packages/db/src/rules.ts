import type pg from 'pg';

import type { ColumnState } from './decisions.ts';
import type { LinkMode } from './slices.ts';

/** Every decision that shapes a copy, as it is now or as it was for one refresh (BR-16). */
export interface StoredRules {
  rootTableId: string;
  root: { schema: string; name: string };
  share: number;
  rowLimit: number;
  language: unknown;
  country: unknown;
  columns: {
    schema: string;
    table: string;
    column: string;
    state: ColumnState;
    maskKind: string | null;
    options: Record<string, unknown>;
    forType: string;
    /** A person wrote why. */
    explained: boolean;
    /** Names may be in it, and a person wrote why (BR-39). */
    allowsNames: boolean;
  }[];
  /** Links with a decision, and all links a reviewer added. */
  links: {
    child: { schema: string; name: string };
    parent: { schema: string; name: string };
    childColumns: string[];
    parentColumns: string[];
    onlyWhen: { column: string; equals: string } | null;
    declared: boolean;
    mode: LinkMode | null;
  }[];
  objects: { kind: string; identity: string; keep: boolean; forPrint: Buffer }[];
  sealedAlwaysInclude: Buffer | null;
}

interface RulesRow {
  rules:
    | (Omit<StoredRules, 'objects' | 'sealedAlwaysInclude'> & {
        objects: (Omit<StoredRules['objects'][number], 'forPrint'> & { forPrint: string })[];
      })
    | null;
  sealed: Buffer | null;
}

function fromRow(row: RulesRow | undefined): StoredRules | undefined {
  if (!row?.rules) return undefined;
  const { objects, ...rules } = row.rules;
  return {
    ...rules,
    objects: objects.map(({ forPrint, ...object }) => ({
      ...object,
      forPrint: Buffer.from(forPrint, 'hex'),
    })),
    sealedAlwaysInclude: row.sealed,
  };
}

/** One statement, so that no decision is half there. Undefined if no slice was chosen. */
export async function readRules(pool: pg.Pool, sourceId: string): Promise<StoredRules | undefined> {
  const { rows } = await pool.query<RulesRow>(
    `SELECT current_rules(source_id) AS rules, sealed_always_include AS sealed
     FROM slice_rules WHERE source_id = $1`,
    [sourceId],
  );
  return fromRow(rows[0]);
}

/** The rules of one version, which never change. */
export async function readRuleVersion(
  pool: pg.Pool,
  sourceId: string,
  version: number,
): Promise<StoredRules | undefined> {
  const { rows } = await pool.query<RulesRow>(
    `SELECT rules, sealed_always_include AS sealed
     FROM rule_versions WHERE source_id = $1 AND version = $2`,
    [sourceId, version],
  );
  return fromRow(rows[0]);
}
