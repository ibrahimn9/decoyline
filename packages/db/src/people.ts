import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import { pageOf } from './pages.ts';
import type { Page, PageRequest } from './pages.ts';
import { inTransaction } from './transaction.ts';

export type SourceRole = 'developer' | 'reviewer';

/** Who sends a request: a person with a session, or the token of a machine. */
export type Caller =
  | {
      kind: 'person';
      personId: string;
      email: string;
      name: string;
      isAdmin: boolean;
      /** Roles per source. An admin has every right without being listed. */
      roles: ReadonlyMap<string, SourceRole>;
    }
  | { kind: 'token'; tokenId: string; sourceId: string; role: SourceRole };

interface PersonRow {
  personId: string;
  email: string;
  name: string;
  isAdmin: boolean;
  roles: { source: string; role: SourceRole }[];
}

const PERSON = sql`p.id AS "personId", p.email, p.name, p.is_admin AS "isAdmin",
  coalesce((SELECT jsonb_agg(jsonb_build_object('source', r.source_id, 'role', r.role))
            FROM source_roles r WHERE r.person_id = p.id), '[]') AS roles`;

const toCaller = (row: PersonRow): Caller => ({
  kind: 'person',
  personId: row.personId,
  email: row.email,
  name: row.name,
  isAdmin: row.isAdmin,
  roles: new Map(row.roles.map(({ source, role }) => [source, role])),
});

/** The person of a session that hasn't expired. Nobody if they were disabled (FR-USR-03). */
export async function findSessionCaller(
  pool: pg.Pool,
  tokenHash: Buffer,
): Promise<Caller | undefined> {
  const { rows } = await pool.query<PersonRow>(
    sql`SELECT ${PERSON} FROM sessions s JOIN people p ON p.id = s.person_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND p.disabled_at IS NULL`,
    [tokenHash],
  );
  return rows[0] && toCaller(rows[0]);
}

/** A token, or `expired` if it exists but may no longer be used (FR-API-02). */
export async function findTokenCaller(
  pool: pg.Pool,
  tokenHash: Buffer,
): Promise<Caller | 'expired' | undefined> {
  const { rows } = await pool.query<{
    tokenId: string;
    sourceId: string;
    role: SourceRole;
    usable: boolean;
  }>(
    `SELECT id AS "tokenId", source_id AS "sourceId", role,
            revoked_at IS NULL AND expires_at > now() AS usable
     FROM api_tokens WHERE token_hash = $1`,
    [tokenHash],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (!row.usable) return 'expired';
  return { kind: 'token', tokenId: row.tokenId, sourceId: row.sourceId, role: row.role };
}

/** What signing in needs. The hash never leaves the API process. */
export async function findPersonToSignIn(
  pool: pg.Pool,
  email: string,
): Promise<{ id: string; passwordHash: string | null; disabled: boolean } | undefined> {
  const { rows } = await pool.query<{ id: string; passwordHash: string | null; disabled: boolean }>(
    `SELECT id, password_hash AS "passwordHash", disabled_at IS NOT NULL AS disabled
     FROM people WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0];
}

export async function startSession(
  pool: pg.Pool,
  personId: string,
  tokenHash: Buffer,
  hours: number,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO sessions (token_hash, person_id, expires_at)
       VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [tokenHash, personId, hours],
    );
    // Ended sessions are of no use to anybody.
    await client.query('DELETE FROM sessions WHERE person_id = $1 AND expires_at <= now()', [
      personId,
    ]);
    await client.query(
      `INSERT INTO history (person_id, action, subject)
       SELECT id, 'person.signed_in', name FROM people WHERE id = $1`,
      [personId],
    );
  });
}

export async function endSession(pool: pg.Pool, tokenHash: Buffer): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

/** Sources a person can see, with their role. An admin sees all of them. */
export async function sourcesOf(
  pool: pg.Pool,
  caller: Extract<Caller, { kind: 'person' }>,
): Promise<{ id: string; name: string; role: SourceRole | 'admin' }[]> {
  const { rows } = await pool.query<{ id: string; name: string; role: SourceRole | 'admin' }>(
    `SELECT s.id, s.name, CASE WHEN $2 THEN 'admin' ELSE r.role::text END AS role
     FROM sources s LEFT JOIN source_roles r ON r.source_id = s.id AND r.person_id = $1
     WHERE ($2 OR r.role IS NOT NULL) AND s.removing_at IS NULL ORDER BY s.name, s.id`,
    [caller.personId, caller.isAdmin],
  );
  return rows;
}

/**
 * When nobody can sign in as an admin: a new invitation for the first admin, whose earlier ones
 * stop working (ADR-026). False if there is an admin already.
 */
export async function inviteFirstAdmin(
  pool: pg.Pool,
  tokenHash: Buffer,
  hours: number,
): Promise<boolean> {
  return inTransaction(pool, async (client) => {
    // Two API processes starting together make one invitation, not two.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('first admin', 0))");
    const { rows: admins } = await client.query(
      `SELECT FROM people WHERE is_admin AND disabled_at IS NULL AND password_hash IS NOT NULL`,
    );
    if (admins.length > 0) return false;
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM people WHERE is_admin AND email IS NULL AND disabled_at IS NULL`,
    );
    let personId = rows[0]?.id;
    if (personId === undefined) {
      const created = await client.query<{ id: string }>(
        `INSERT INTO people (name, is_admin) VALUES ('Admin', true) RETURNING id`,
      );
      personId = created.rows[0]?.id;
    }
    await client.query('DELETE FROM invitations WHERE person_id = $1 AND used_at IS NULL', [
      personId,
    ]);
    await client.query(
      `INSERT INTO invitations (token_hash, person_id, expires_at)
       VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [tokenHash, personId, hours],
    );
    return true;
  });
}

export type InvitationRefusal = 'not_found' | 'email_required' | 'name_in_use';

/**
 * Uses an invitation once: the person gets their password, and the first admin their email too.
 * Answers the person, or why not.
 */
export async function acceptInvitation(
  pool: pg.Pool,
  tokenHash: Buffer,
  person: { passwordHash: string; name?: string | undefined; email?: string | undefined },
): Promise<{ personId: string } | { refused: InvitationRefusal }> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ personId: string; email: string | null }>(
      `SELECT i.person_id AS "personId", p.email FROM invitations i
       JOIN people p ON p.id = i.person_id
       WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.expires_at > now()
         AND p.disabled_at IS NULL
       FOR UPDATE OF i`,
      [tokenHash],
    );
    const found = rows[0];
    if (!found) return { refused: 'not_found' };
    const email = found.email ?? person.email;
    if (email === undefined) return { refused: 'email_required' };
    const { rows: others } = await client.query(
      'SELECT FROM people WHERE lower(email) = lower($1) AND id <> $2',
      [email, found.personId],
    );
    if (others.length > 0) return { refused: 'name_in_use' };
    await client.query('UPDATE invitations SET used_at = now() WHERE token_hash = $1', [tokenHash]);
    await client.query(
      `UPDATE people SET password_hash = $2, email = $3, name = coalesce($4, name) WHERE id = $1`,
      [found.personId, person.passwordHash, email, person.name ?? null],
    );
    await client.query(
      `INSERT INTO history (person_id, action, subject)
       SELECT id, 'person.joined', name FROM people WHERE id = $1`,
      [found.personId],
    );
    return { personId: found.personId };
  });
}

export interface PersonListed {
  id: string;
  email: string | null;
  name: string;
  isAdmin: boolean;
  disabled: boolean;
  /** Has used an invitation. */
  joined: boolean;
  createdAt: Date;
  roles: { sourceId: string; role: SourceRole }[];
}

const LISTED = sql`p.id, p.email, p.name, p.is_admin AS "isAdmin",
  p.disabled_at IS NOT NULL AS disabled, p.password_hash IS NOT NULL AS joined,
  p.created_at AS "createdAt",
  coalesce((SELECT jsonb_agg(jsonb_build_object('sourceId', r.source_id, 'role', r.role)
                             ORDER BY r.source_id)
            FROM source_roles r WHERE r.person_id = p.id), '[]') AS roles`;

export async function listPeople(pool: pg.Pool, page: PageRequest): Promise<Page<PersonListed>> {
  const { rows } = await pool.query<PersonListed>(
    sql`SELECT ${LISTED} FROM people p
        WHERE $1::uuid IS NULL OR p.id > $1 ORDER BY p.id LIMIT $2`,
    [page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export async function findPerson(
  pool: pg.Pool,
  personId: string,
): Promise<PersonListed | undefined> {
  const { rows } = await pool.query<PersonListed>(
    sql`SELECT ${LISTED} FROM people p WHERE p.id = $1`,
    [personId],
  );
  return rows[0];
}

export type PeopleRefusal = 'not_found' | 'name_in_use' | 'self';

const note = (
  client: pg.ClientBase,
  by: string,
  action: string,
  personId: string,
  details: Record<string, unknown> = {},
) =>
  client.query(
    `INSERT INTO history (person_id, action, subject, details)
     SELECT $1, $2, name, $4::jsonb || jsonb_build_object('person_id', id) FROM people WHERE id = $3`,
    [by, action, personId, details],
  );

/** Adds a person who can sign in once they used the invitation (FR-USR-02). */
export async function invitePerson(
  pool: pg.Pool,
  by: string,
  person: { email: string; name: string; isAdmin: boolean },
  tokenHash: Buffer,
  hours: number,
): Promise<{ personId: string } | { refused: PeopleRefusal }> {
  return inTransaction(pool, async (client) => {
    const { rows: taken } = await client.query(
      'SELECT FROM people WHERE lower(email) = lower($1)',
      [person.email],
    );
    if (taken.length > 0) return { refused: 'name_in_use' };
    const { rows } = await client.query<{ id: string }>(
      'INSERT INTO people (email, name, is_admin) VALUES ($1, $2, $3) RETURNING id',
      [person.email, person.name, person.isAdmin],
    );
    const personId = rows[0]?.id ?? '';
    await client.query(
      `INSERT INTO invitations (token_hash, person_id, expires_at)
       VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [tokenHash, personId, hours],
    );
    await note(client, by, 'person.invited', personId, { is_admin: person.isAdmin });
    return { personId };
  });
}

/**
 * A new link for a person who isn't disabled: when the first one expired, or to set another
 * password. Earlier links stop working.
 */
export async function inviteAgain(
  pool: pg.Pool,
  by: string,
  personId: string,
  tokenHash: Buffer,
  hours: number,
): Promise<PeopleRefusal | null> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'SELECT FROM people WHERE id = $1 AND disabled_at IS NULL AND email IS NOT NULL FOR UPDATE',
      [personId],
    );
    if (rows.length === 0) return 'not_found';
    await client.query('DELETE FROM invitations WHERE person_id = $1 AND used_at IS NULL', [
      personId,
    ]);
    await client.query(
      `INSERT INTO invitations (token_hash, person_id, expires_at)
       VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [tokenHash, personId, hours],
    );
    await note(client, by, 'person.invited_again', personId);
    return null;
  });
}

/**
 * Name, admin and disabled (FR-USR-03). Nobody disables themselves or takes their own admin
 * right, so that there is always someone who can undo it.
 */
export async function changePerson(
  pool: pg.Pool,
  by: string,
  personId: string,
  change: {
    name?: string | undefined;
    isAdmin?: boolean | undefined;
    disabled?: boolean | undefined;
  },
): Promise<PeopleRefusal | null> {
  return inTransaction(pool, async (client) => {
    // One change of admins at a time, so that two admins can't remove each other.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('admins', 0))");
    const { rows } = await client.query<{ name: string; isAdmin: boolean; disabled: boolean }>(
      `SELECT name, is_admin AS "isAdmin", disabled_at IS NOT NULL AS disabled
       FROM people WHERE id = $1 FOR UPDATE`,
      [personId],
    );
    const before = rows[0];
    if (!before) return 'not_found';
    if (personId === by && (change.isAdmin === false || change.disabled === true)) return 'self';
    if (change.name !== undefined && change.name !== before.name) {
      await client.query('UPDATE people SET name = $2 WHERE id = $1', [personId, change.name]);
      await note(client, by, 'person.renamed', personId);
    }
    if (change.isAdmin !== undefined && change.isAdmin !== before.isAdmin) {
      await client.query('UPDATE people SET is_admin = $2 WHERE id = $1', [
        personId,
        change.isAdmin,
      ]);
      await note(
        client,
        by,
        change.isAdmin ? 'person.made_admin' : 'person.admin_removed',
        personId,
      );
    }
    if (change.disabled === true && !before.disabled) {
      await client.query('SELECT disable_person($1, $2)', [personId, by]);
    } else if (change.disabled === false && before.disabled) {
      await client.query('UPDATE people SET disabled_at = NULL WHERE id = $1', [personId]);
      await note(client, by, 'person.enabled', personId);
    }
    return null;
  });
}

/** Gives a role on one source, or takes it away with null (FR-USR-02). */
export async function setRole(
  pool: pg.Pool,
  by: string,
  sourceId: string,
  personId: string,
  role: SourceRole | null,
): Promise<PeopleRefusal | null> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ name: string }>('SELECT name FROM people WHERE id = $1', [
      personId,
    ]);
    if (!rows[0]) return 'not_found';
    const { rows: changed } =
      role === null
        ? await client.query(
            'DELETE FROM source_roles WHERE source_id = $1 AND person_id = $2 RETURNING role',
            [sourceId, personId],
          )
        : await client.query(
            `INSERT INTO source_roles (source_id, person_id, role) VALUES ($1, $2, $3)
             ON CONFLICT (source_id, person_id) DO UPDATE SET role = excluded.role
             WHERE source_roles.role <> excluded.role RETURNING role`,
            [sourceId, personId, role],
          );
    if (changed.length > 0) {
      await client.query(
        `INSERT INTO history (source_id, person_id, action, subject, details)
         VALUES ($1, $2, $3, $4, jsonb_build_object('person_id', $5::uuid, 'role', $6::text))`,
        [sourceId, by, role === null ? 'role.removed' : 'role.given', rows[0].name, personId, role],
      );
    }
    return null;
  });
}
