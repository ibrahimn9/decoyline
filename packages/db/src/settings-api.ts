import type pg from 'pg';

import { pageOf } from './pages.ts';
import type { Page, PageRequest } from './pages.ts';
import { inTransaction } from './transaction.ts';

/** The defaults an admin chose. What is missing is built in. */
export async function readDefaultLimits(pool: pg.Pool): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ limits: Record<string, number> }>(
    'SELECT limits FROM default_limits',
  );
  return rows[0]?.limits ?? {};
}

/** Null gives a limit back its built-in value. Writes what changed in history. */
export async function changeDefaultLimits(
  pool: pg.Pool,
  personId: string,
  changes: Record<string, number | null>,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ before: Record<string, number> }>(
      'SELECT limits AS before FROM default_limits FOR UPDATE',
    );
    const before = rows[0]?.before ?? {};
    const merged = { ...before, ...changes };
    const after = Object.fromEntries(
      Object.entries(merged).filter((entry): entry is [string, number] => entry[1] !== null),
    );
    await client.query(
      'UPDATE default_limits SET limits = $1, changed_by = $2, changed_at = now()',
      [JSON.stringify(after), personId],
    );
    await client.query(
      `INSERT INTO history (person_id, action, subject, details)
       VALUES ($1, 'settings.changed', 'default limits', $2)`,
      [personId, JSON.stringify({ from: before, to: after })],
    );
  });
}

export interface HistoryRow {
  id: string;
  at: Date;
  action: string;
  subject: string;
  personId: string | null;
  personName: string | null;
  tokenId: string | null;
  tokenName: string | null;
  details: Record<string, unknown>;
}

/** Who did what to a source, the newest first (FR-HIS-01). It outlives what it names. */
export async function listHistory(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<HistoryRow>> {
  const { rows } = await pool.query<HistoryRow>(
    `SELECT h.id, h.created_at AS at, h.action, h.subject, h.person_id AS "personId",
            p.name AS "personName", h.token_id AS "tokenId", k.name AS "tokenName", h.details
     FROM history h LEFT JOIN people p ON p.id = h.person_id
     LEFT JOIN api_tokens k ON k.id = h.token_id
     WHERE h.source_id = $1 AND ($2::uuid IS NULL OR h.id < $2)
     ORDER BY h.id DESC LIMIT $3`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}
