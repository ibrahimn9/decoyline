import type pg from 'pg';

/** What the `:id` of an API path names (ADR-026). */
export type Scope = 'source' | 'column' | 'object' | 'link' | 'plan' | 'refresh' | 'copy' | 'token';

/** Each finds the source of an id, unless that source is being removed: then it is gone already. */
const SOURCE_OF: Record<Scope, string> = {
  source: 'SELECT s.id AS source FROM sources s WHERE s.id = $1 AND s.removing_at IS NULL',
  column: `SELECT s.id AS source FROM source_columns c JOIN source_tables t ON t.id = c.table_id
           JOIN sources s ON s.id = t.source_id WHERE c.id = $1 AND s.removing_at IS NULL`,
  object: `SELECT s.id AS source FROM source_objects o JOIN sources s ON s.id = o.source_id
           WHERE o.id = $1 AND s.removing_at IS NULL`,
  link: `SELECT s.id AS source FROM source_links l JOIN sources s ON s.id = l.source_id
         WHERE l.id = $1 AND s.removing_at IS NULL`,
  plan: `SELECT s.id AS source FROM plans p JOIN sources s ON s.id = p.source_id
         WHERE p.id = $1 AND s.removing_at IS NULL`,
  refresh: `SELECT s.id AS source FROM refreshes r JOIN sources s ON s.id = r.source_id
            WHERE r.id = $1 AND s.removing_at IS NULL`,
  copy: `SELECT s.id AS source FROM copies c JOIN sources s ON s.id = c.source_id
         WHERE c.id = $1 AND s.removing_at IS NULL`,
  token: `SELECT s.id AS source FROM api_tokens k JOIN sources s ON s.id = k.source_id
          WHERE k.id = $1 AND s.removing_at IS NULL`,
};

/** The source that an id belongs to, or nothing if there is no such thing. */
export async function sourceOf(
  pool: pg.Pool,
  scope: Scope,
  id: string,
): Promise<string | undefined> {
  const { rows } = await pool.query<{ source: string }>(SOURCE_OF[scope], [id]);
  return rows[0]?.source;
}
