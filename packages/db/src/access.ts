import type pg from 'pg';

/** What the `:id` of an API path names (ADR-026). */
export type Scope = 'source' | 'column' | 'object' | 'link' | 'plan' | 'refresh' | 'copy' | 'token';

const SOURCE_OF: Record<Scope, string> = {
  source: 'SELECT id AS source FROM sources WHERE id = $1',
  column: `SELECT t.source_id AS source FROM source_columns c
           JOIN source_tables t ON t.id = c.table_id WHERE c.id = $1`,
  object: 'SELECT source_id AS source FROM source_objects WHERE id = $1',
  link: 'SELECT source_id AS source FROM source_links WHERE id = $1',
  plan: 'SELECT source_id AS source FROM plans WHERE id = $1',
  refresh: 'SELECT source_id AS source FROM refreshes WHERE id = $1',
  copy: 'SELECT source_id AS source FROM copies WHERE id = $1',
  token: 'SELECT source_id AS source FROM api_tokens WHERE id = $1',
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
