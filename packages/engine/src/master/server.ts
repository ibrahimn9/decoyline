import { randomBytes } from 'node:crypto';

import pg from 'pg';

import { literal, passwordVerifier, quoteIdent, sql } from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import { VALUE_FORMATS } from '../structure/index.ts';

/**
 * Anything that goes wrong on the copies server. The message is ours: PostgreSQL's own can quote
 * a row or a definition (BR-31).
 */
export class CopiesError extends Error {
  override readonly name = 'CopiesError';
}

/** Owns everything inside a master, can't sign in and owns no database (LLD 5 §3). */
export const OBJECTS_ROLE = 'dl_objects';

const LETTERS = 'abcdefghjkmnpqrstvwxyz23456789';

/** Names of databases and accounts are visible to everyone on the server, so they say nothing. */
export const randomName = (prefix: 'dl_m_' | 'dl_c_' | 'dl_u_'): string =>
  prefix + Array.from(randomBytes(10), (byte) => LETTERS[byte % LETTERS.length]).join('');

/** How text is stored and sorted. A copy does it like the source. */
export interface Locale {
  encoding: string;
  /** pg_database.datlocprovider: c, i or b. */
  provider: string;
  collate: string;
  ctype: string;
  /** Of the providers ICU and builtin. */
  locale: string | null;
}

export async function readLocale(client: pg.Client): Promise<Locale> {
  const { rows } = await client.query<Locale>(
    // The column with the name of the locale has another name in each version.
    `SELECT pg_encoding_to_char(d.encoding) AS encoding, d.datlocprovider::text AS provider,
            d.datcollate::text AS collate, d.datctype::text AS ctype,
            coalesce(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale') AS locale
     FROM pg_database d WHERE datname = current_database()`,
  );
  if (!rows[0]) throw new Error('the database is not in its own catalog');
  return rows[0];
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};

/** The account that fills a master is found by its name, also after a crash. */
export const builderOf = (master: string): string => master.replace(/^dl_m_/, 'dl_b_');
export const masterOf = (builder: string): string => builder.replace(/^dl_b_/, 'dl_m_');

export interface Builder {
  name: string;
  password: string;
}

/**
 * The server that holds masters and copies, through the worker's account (`COPIES_URL`). That
 * account makes databases and accounts. It never runs anything that came from a source.
 */
export class CopiesServer {
  readonly #url: string;
  readonly #client: pg.Client;

  private constructor(url: string, client: pg.Client) {
    this.#url = url;
    this.#client = client;
  }

  static async open(url: string): Promise<CopiesServer> {
    return new CopiesServer(url, await connect(url));
  }

  async close(): Promise<void> {
    await this.#client.end().catch(() => undefined);
  }

  /** Checks what must be true before anything is copied here, and adds the role for objects. */
  async prepare(sourceVersion: number): Promise<void> {
    const { rows } = await this.#query<{ version: number; canCreate: boolean; open: string[] }>(
      sql`SELECT current_setting('server_version_num')::integer / 10000 AS version,
                 rolsuper OR (rolcreatedb AND rolcreaterole) AS "canCreate",
                 ARRAY(SELECT datname::text FROM pg_database d
                       WHERE datallowconn AND datname !~ '^dl_[mc]_'
                         AND has_database_privilege('public', d.oid, 'CONNECT')
                       ORDER BY 1) AS open
          FROM pg_roles WHERE rolname = current_user`,
    );
    const { version = 0, canCreate = false, open = [] } = rows[0] ?? {};
    if (version !== sourceVersion) {
      throw new CopiesError(
        `The copies server runs PostgreSQL ${version} and the source ${sourceVersion}. They must be the same (BR-03).`,
      );
    }
    if (!canCreate) {
      throw new CopiesError('The account of the copies server needs CREATEDB and CREATEROLE.');
    }
    if (open.length > 0) {
      throw new CopiesError(
        `Every account may open ${open.join(', ')} on the copies server. Run REVOKE ALL ON DATABASE … FROM PUBLIC first.`,
      );
    }
    await this.#query(sql`
      DO $$ BEGIN
        CREATE ROLE ${quoteIdent(OBJECTS_ROLE)} NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
    await this.#joinRole(OBJECTS_ROLE);
  }

  /** The rights of a role: to hand over its objects and end its sessions. A superuser has them. */
  async #joinRole(role: string): Promise<void> {
    await this.#query(sql`
      DO $$ BEGIN
        IF NOT pg_has_role(current_user, ${literal(role)}, 'USAGE') THEN
          GRANT ${quoteIdent(role)} TO CURRENT_USER;
        END IF;
      END $$`);
  }

  /**
   * An empty database nobody can connect to, except the account that fills it. It is closed from
   * its first moment: PostgreSQL would otherwise let every account in until the next statement.
   */
  async createMaster(name: string, locale: Locale): Promise<void> {
    const { encoding, provider, collate, ctype, locale: own } = locale;
    const how = ((): SqlText => {
      switch (provider) {
        case 'c':
          return sql`LOCALE_PROVIDER libc`;
        case 'i':
          return sql`LOCALE_PROVIDER icu ICU_LOCALE ${literal(own ?? '')}`;
        case 'b':
          return sql`LOCALE_PROVIDER builtin BUILTIN_LOCALE ${literal(own ?? '')}`;
        default:
          throw new CopiesError('The source sorts text in a way that Decoyline doesn’t know.');
      }
    })();
    try {
      await this.#client.query(
        sql`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0 ENCODING ${literal(encoding)}
            LC_COLLATE ${literal(collate)} LC_CTYPE ${literal(ctype)} ${how}
            ALLOW_CONNECTIONS false CONNECTION LIMIT 8`,
      );
    } catch (error) {
      const code = codeOf(error);
      if (code !== '42809' && code !== '22023') throw refused('create a database', error);
      throw new CopiesError(
        `The copies server can’t sort text like the source: it has no locale ${own ?? collate}.`,
      );
    }
    await this.#query(sql`REVOKE ALL ON DATABASE ${quoteIdent(name)} FROM PUBLIC`);
  }

  /**
   * A login for one master only. Functions of the source can run while it is built, for a check or
   * an index, and must not have the rights of the worker's account.
   */
  async createBuilder(database: string): Promise<Builder> {
    const name = builderOf(database);
    const password = randomBytes(24).toString('hex');
    const [role, db, objects] = [quoteIdent(name), quoteIdent(database), quoteIdent(OBJECTS_ROLE)];
    await this.#query(
      sql`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
          CONNECTION LIMIT 8 PASSWORD ${literal(await passwordVerifier(password))}`,
    );
    // To be able to end its sessions, whatever they are doing.
    await this.#joinRole(name);
    await this.#query(sql`GRANT ${objects} TO ${role}`);
    await this.#query(sql`GRANT CONNECT ON DATABASE ${db} TO ${role}`);
    await this.#query(sql`GRANT CREATE, TEMPORARY ON DATABASE ${db} TO ${objects}`);
    await this.#query(sql`ALTER DATABASE ${db} WITH ALLOW_CONNECTIONS true`);
    await this.#inside(database, sql`ALTER SCHEMA public OWNER TO ${objects}`);
    return { name, password };
  }

  /** A connection of the builder, as the role that owns the objects. */
  async connectBuilder(database: string, { name, password }: Builder): Promise<pg.Client> {
    const client = await connect(this.#address(database, name, password));
    try {
      await client.query(sql`SET ROLE ${quoteIdent(OBJECTS_ROLE)}`);
      // A policy must never hide a row from the leak check: PostgreSQL then refuses instead.
      await client.query('SET row_security = off');
      await client.query('SET search_path = pg_catalog');
      await client.query(VALUE_FORMATS);
      return client;
    } catch (error) {
      await client.end().catch(() => undefined);
      throw refused('sign in', error);
    }
  }

  /** Ends every session of the builder and removes its account. Also when it's gone already. */
  async dropBuilder(database: string): Promise<void> {
    const name = builderOf(database);
    const { rows } = await this.#query(sql`SELECT FROM pg_roles WHERE rolname = $1`, [name]);
    if (rows.length === 0) return;
    const role = quoteIdent(name);
    await this.#query(sql`ALTER ROLE ${role} NOLOGIN`);
    await this.#endSessions(sql`usename = $1`, [name]);
    if (await this.hasDatabase(database)) {
      await this.#query(sql`REVOKE ALL ON DATABASE ${quoteIdent(database)} FROM ${role}`);
    }
    await this.#query(sql`DROP ROLE ${role}`);
  }

  async hasDatabase(name: string): Promise<boolean> {
    const { rows } = await this.#query(sql`SELECT FROM pg_database WHERE datname = $1`, [name]);
    return rows.length > 0;
  }

  /** Nobody can open it any more. Copies are made from it. */
  async sealMaster(name: string): Promise<void> {
    await this.#query(
      sql`ALTER DATABASE ${quoteIdent(name)} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`,
    );
    await this.#endSessions(sql`datname = $1`, [name]);
  }

  /** Really deletes it, with whoever is connected. Works again if it was half done. */
  async dropDatabase(name: string): Promise<void> {
    if (!(await this.hasDatabase(name))) return;
    const database = quoteIdent(name);
    await this.#query(
      sql`ALTER DATABASE ${database} WITH ALLOW_CONNECTIONS false IS_TEMPLATE false`,
    );
    await this.#query(sql`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }

  /** Every master, copy and account of ours that is here, whatever our own database says. */
  async leftovers(): Promise<{ databases: string[]; accounts: string[] }> {
    const { rows } = await this.#query<{ databases: string[]; accounts: string[] }>(
      sql`SELECT ARRAY(SELECT datname::text FROM pg_database
                       WHERE datname ~ '^dl_[mc]_' ORDER BY 1) AS databases,
                 ARRAY(SELECT rolname::text FROM pg_roles
                       WHERE rolname ~ '^dl_[bu]_' ORDER BY 1) AS accounts`,
    );
    return rows[0] ?? { databases: [], accounts: [] };
  }

  /** Bytes of all masters and copies. PostgreSQL can't say how much room the disk has. */
  async usedBytes(): Promise<number> {
    const { rows } = await this.#query<{ size: number }>(
      sql`SELECT coalesce(sum(pg_database_size(oid)), 0)::float8 AS size
          FROM pg_database WHERE datname ~ '^dl_[mc]_'`,
    );
    return rows[0]?.size ?? 0;
  }

  async sizeOf(name: string): Promise<number> {
    const { rows } = await this.#query<{ size: number }>(
      sql`SELECT pg_database_size(oid)::float8 AS size FROM pg_database WHERE datname = $1`,
      [name],
    );
    return rows[0]?.size ?? 0;
  }

  async #endSessions(which: SqlText, values: unknown[]): Promise<void> {
    await this.#query(
      sql`SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND ${which}`,
      values,
    );
  }

  /** Runs statements of ours in another database, as the worker's account. */
  async #inside(database: string, ...statements: SqlText[]): Promise<void> {
    const client = await connect(this.#address(database));
    try {
      await client.query('SET search_path = pg_catalog');
      for (const statement of statements) await client.query(statement);
    } catch (error) {
      throw refused('prepare a database', error);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  #address(database: string, user?: string, password?: string): string {
    const url = new URL(this.#url);
    url.pathname = `/${encodeURIComponent(database)}`;
    if (user !== undefined) url.username = user;
    if (password !== undefined) url.password = password;
    return url.href;
  }

  async #query<T extends pg.QueryResultRow>(text: SqlText, values: unknown[] = []) {
    try {
      return await this.#client.query<T>(text, values);
    } catch (error) {
      throw refused('do what it must', error);
    }
  }
}

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    application_name: 'decoyline',
  });
  // Without a listener, a connection lost between two queries would end the whole process.
  client.on('error', () => undefined);
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw new CopiesError(`The copies server can’t be reached (${codeOf(error)}).`);
  }
}

const refused = (what: string, error: unknown): unknown => {
  if (!(error instanceof pg.DatabaseError)) return error;
  return new CopiesError(`The copies server refused to ${what} (${codeOf(error)}).`);
};
