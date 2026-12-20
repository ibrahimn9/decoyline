import { randomBytes } from 'node:crypto';

import pg from 'pg';

import { literal, passwordVerifier, quoteIdent, sql, wholeNumber } from '../sql/index.ts';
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
export const randomName = (prefix: 'dl_m_'): string =>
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

/**
 * A copy's database and account share the end of their names. While it is made, or made again, its
 * database has a name of its own, so that a half-finished one can't be taken for a copy.
 */
export const partOf = (name: string): string => name.slice('dl_c_'.length);
const unfinished = (database: string): string => `dl_r_${partOf(database)}`;

export interface CopyNames {
  /** `dl_c_…` */
  database: string;
  /** `dl_u_…` */
  login: string;
}

/** What PostgreSQL stores for a password, and nothing that could be a password itself. */
const VERIFIER = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;
const COPY_CONNECTIONS = 20;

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
                       WHERE datallowconn AND datname !~ '^dl_[mcr]_'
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
    if (!(await this.#hasRole(name))) return;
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
    await this.#endSessions(sql`datname = $1`, [name]);
    // Not WITH (FORCE): it's refused while PostgreSQL's own cleaner is at work in the database.
    await this.#query(sql`DROP DATABASE IF EXISTS ${database}`);
  }

  /**
   * Makes a closed copy of a master, beside the one that may be in use already, and the account it
   * belongs to. Works again if it was half done. Nobody can open it before `placeCopy`.
   */
  async cloneMaster(
    master: string,
    { database, login }: CopyNames,
    verifier: string | null,
  ): Promise<void> {
    const clone = unfinished(database);
    const [name, role] = [quoteIdent(clone), quoteIdent(login)];
    await this.dropDatabase(clone);
    if (!(await this.#hasRole(login))) {
      await this.#query(
        sql`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
            CONNECTION LIMIT ${wholeNumber(COPY_CONNECTIONS)}`,
      );
    }
    await this.#joinRole(login);
    if (verifier !== null) await this.setPassword(login, verifier);
    // Closed from its first moment: every other account could open it until the next statement.
    await this.#query(
      sql`CREATE DATABASE ${name} TEMPLATE ${quoteIdent(master)} STRATEGY wal_log
          OWNER ${role} ALLOW_CONNECTIONS false`,
    );
    await this.#query(sql`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await this.#query(sql`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`);
    // The owner can then change tables and run migrations (FR-CPY-03). Schemas first: PostgreSQL
    // gives a function only to an account that may create one in the same schema.
    const objects = quoteIdent(OBJECTS_ROLE);
    await this.#inside(
      clone,
      sql`DO $$ DECLARE one regnamespace; BEGIN
            FOR one IN SELECT oid FROM pg_namespace WHERE nspowner = ${literal(OBJECTS_ROLE)}::regrole
            LOOP
              EXECUTE format('ALTER SCHEMA %s OWNER TO %I', one, ${literal(login)});
            END LOOP;
          END $$`,
      sql`REASSIGN OWNED BY ${objects} TO ${role}`,
    );
    await this.#query(sql`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
  }

  /** Puts a finished clone in its place, instead of the one before it, and opens it. */
  async placeCopy({ database, login }: CopyNames): Promise<void> {
    const clone = quoteIdent(unfinished(database));
    await this.#endSessions(sql`datname = $1`, [unfinished(database)]);
    await this.dropDatabase(database);
    await this.#query(sql`ALTER DATABASE ${clone} RENAME TO ${quoteIdent(database)}`);
    await this.#query(sql`ALTER DATABASE ${quoteIdent(database)} WITH ALLOW_CONNECTIONS true`);
    await this.#query(sql`ALTER ROLE ${quoteIdent(login)} LOGIN`);
  }

  async setPassword(login: string, verifier: string): Promise<void> {
    if (!VERIFIER.test(verifier)) throw new CopiesError('This isn’t the hash of a password.');
    await this.#query(sql`ALTER ROLE ${quoteIdent(login)} PASSWORD ${literal(verifier)}`);
  }

  /** Nobody can use it any more, and whoever does is thrown out. It isn't deleted. */
  async closeCopy({ database, login }: CopyNames): Promise<void> {
    if (await this.#hasRole(login)) {
      await this.#query(sql`ALTER ROLE ${quoteIdent(login)} NOLOGIN`);
      await this.#endSessions(sql`usename = $1`, [login]);
    }
    if (await this.hasDatabase(database)) {
      await this.#query(sql`ALTER DATABASE ${quoteIdent(database)} WITH ALLOW_CONNECTIONS false`);
      await this.#endSessions(sql`datname = $1`, [database]);
    }
  }

  /** Really deletes it, with its account (FR-CPY-06). Works again if it was half done. */
  async dropCopy(copy: CopyNames): Promise<void> {
    await this.closeCopy(copy);
    await this.dropDatabase(unfinished(copy.database));
    await this.dropDatabase(copy.database);
    if (await this.#hasRole(copy.login)) {
      await this.#query(sql`DROP ROLE ${quoteIdent(copy.login)}`);
    }
  }

  /** Deletes a clone that was never finished. */
  async dropUnfinished({ database }: CopyNames): Promise<void> {
    await this.dropDatabase(unfinished(database));
  }

  async #hasRole(name: string): Promise<boolean> {
    const { rows } = await this.#query(sql`SELECT FROM pg_roles WHERE rolname = $1`, [name]);
    return rows.length > 0;
  }

  /** Every database and account of ours that is here, whatever our own database says. */
  async leftovers(): Promise<{ name: string; open: boolean }[]> {
    const { rows } = await this.#query<{ name: string; open: boolean }>(
      sql`SELECT datname::text AS name, datallowconn AS open
          FROM pg_database WHERE datname ~ '^dl_[mcr]_'
          UNION ALL
          SELECT rolname::text, rolcanlogin FROM pg_roles WHERE rolname ~ '^dl_[bu]_'
          ORDER BY 1`,
    );
    return rows;
  }

  /**
   * Bytes of all masters and copies, and of the files beside them: the transaction log, and the
   * temporary files of sorts and index builds. PostgreSQL can't say how much room the disk has.
   */
  async space(): Promise<Space> {
    const { rows } = await this.#query<{ mayLook: boolean }>(
      sql`SELECT has_function_privilege('pg_ls_waldir()', 'EXECUTE')
             AND has_function_privilege('pg_ls_tmpdir()', 'EXECUTE') AS "mayLook"`,
    );
    if (!rows[0]?.mayLook) {
      throw new CopiesError(
        'The account of the copies server can’t see how much room is left. Run GRANT EXECUTE ON FUNCTION pg_ls_waldir(), pg_ls_tmpdir() TO that account, in the database of COPIES_URL.',
      );
    }
    const sizes = await this.#query<Space>(
      sql`SELECT (coalesce(sum(pg_database_size(oid)), 0)
                  + (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir())
                  + (SELECT coalesce(sum(size), 0) FROM pg_ls_tmpdir()))::float8 AS used,
                 pg_size_bytes(current_setting('max_wal_size'))::float8 AS "mostLog"
          FROM pg_database WHERE datname ~ '^dl_[mcr]_'`,
    );
    const [space] = sizes.rows;
    if (!space) throw new CopiesError('The copies server didn’t say how much room is used.');
    return space;
  }

  async sizeOf(name: string): Promise<number> {
    const { rows } = await this.#query<{ size: number }>(
      sql`SELECT pg_database_size(oid)::float8 AS size FROM pg_database WHERE datname = $1`,
      [name],
    );
    return rows[0]?.size ?? 0;
  }

  /**
   * Only what people and programs opened. PostgreSQL's own cleaner starts by itself in any database
   * with enough new rows, and only a superuser may stop it. Whatever needs the database to itself
   * makes the cleaner leave.
   */
  async #endSessions(which: SqlText, values: unknown[]): Promise<void> {
    await this.#query(
      sql`SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity
          WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND ${which}`,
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

export interface Space {
  used: number;
  /**
   * How far the transaction log grows before PostgreSQL recycles it. Everything written goes there
   * as well, so for a while it takes as much room again.
   */
  mostLog: number;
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
