import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { searchText, startPostgres, startSampleSource, withClient } from '@decoyline/testing';
import type { SampleSource, TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SourceError, withSource } from '../src/structure/index.ts';
import type { SourceAddress, TlsMode } from '../src/structure/index.ts';
import { addressOf } from './support.ts';

const nothing = () => Promise.resolve('connected');

async function failure(address: SourceAddress, work = nothing): Promise<SourceError> {
  const error: unknown = await withSource(address, work).catch((e: unknown) => e);
  if (!(error instanceof SourceError)) throw new Error(`not refused: ${String(error)}`);
  return error;
}

describe('withSource (LLD 2 §1)', () => {
  let source: SampleSource;
  let address: SourceAddress;

  beforeAll(async () => {
    source = await startSampleSource();
    address = addressOf(source.readerUrl);
  });
  afterAll(async () => {
    await source.stop();
  });

  it('reads inside one read-only snapshot, with limits', async () => {
    const settings = await withSource(address, async ({ client, version }) => {
      expect(version).toBe(18);
      const { rows } = await client.query<Record<string, string>>(`
        SELECT current_setting('transaction_read_only') AS read_only,
               current_setting('transaction_isolation') AS isolation,
               current_setting('row_security') AS row_security,
               current_setting('search_path') AS search_path,
               current_setting('statement_timeout') AS statement_timeout,
               current_setting('lock_timeout') AS lock_timeout`);
      return rows[0];
    });
    expect(settings).toEqual({
      read_only: 'on',
      isolation: 'repeatable read',
      row_security: 'off',
      search_path: 'pg_catalog',
      statement_timeout: '10min',
      lock_timeout: '5s',
    });
  });

  it('refuses an account that can write, and says how to fix it (FR-SRC-02)', async () => {
    const error = await failure({ ...addressOf(source.adminUrl) });
    expect(error.code).toBe('can_write');
    expect(error.problems).toContainEqual({
      problem: 'The account has SUPERUSER',
      fix: 'ALTER ROLE postgres NOSUPERUSER;',
    });
  });

  it('refuses an unsupported version and names it', async () => {
    const old = await startPostgres({ image: 'postgres:14.25-alpine' });
    try {
      const error = await failure(addressOf(old.adminUrl));
      expect(error.code).toBe('unsupported_version');
      expect(error.message).toBe('The source runs PostgreSQL 14. Decoyline supports 15 to 19.');
    } finally {
      await old.stop();
    }
  });

  it.each([
    ['a wrong password', { password: 'secret-typo' }, 'sign_in_failed'],
    ['an unknown database', { database: 'nothing' }, 'sign_in_failed'],
    ['a closed port', { port: 1 }, 'unreachable'],
    ['an unknown host', { host: 'nothing.invalid' }, 'unreachable'],
    ['no encryption when it is required', { tls: 'require' as const }, 'tls_failed'],
  ])('explains %s without showing the password', async (_, change, code) => {
    const error = await failure({ ...address, ...change });
    expect(error.code).toBe(code);
    expect(JSON.stringify(error) + error.message).not.toMatch(/secret-typo|reader_test/);
  });

  it("drops PostgreSQL's own text, which can quote a row (BR-31)", async () => {
    const error = await failure(address, () =>
      withSource(address, async ({ client }) => {
        await client.query('SELECT full_name::integer FROM crm.customers WHERE iban IS NOT NULL');
        return '';
      }),
    );
    expect(error.code).toBe('query_failed');
    expect(error.message).toContain('22P02');
    expect(error.cause).toBeUndefined();
    const everything = `${error.message} ${String(error.stack)} ${JSON.stringify(error)}`;
    expect(searchText(everything, 'error')).toEqual([]);
  });

  it('fails instead of hiding rows when the account is subject to row security (BR-02)', async () => {
    await withClient(source.adminUrl, (admin) =>
      admin.query(`CREATE ROLE limited LOGIN PASSWORD 'x'; GRANT pg_read_all_data TO limited`),
    );
    const error = await failure({ ...address, user: 'limited', password: 'x' }, () =>
      withSource({ ...address, user: 'limited', password: 'x' }, async ({ client }) => {
        await client.query('SELECT count(*) FROM objects.tickets');
        return '';
      }),
    );
    expect(error.message).toMatch(/42501.*row-level security/);
  });
});

describe('TLS modes', () => {
  let server: TestPostgres;
  let address: SourceAddress;
  let authority: string;

  beforeAll(async () => {
    const folder = mkdtempSync(join(tmpdir(), 'decoyline-tls-'));
    const openssl = (...args: string[]) =>
      execFileSync('openssl', args, { cwd: folder, stdio: 'pipe' });
    const subject = (name: string) => ['-subj', `/CN=${name}`, '-days', '2'];
    openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
      ...subject('Test authority'),
    );
    openssl(
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'server.key',
      '-out',
      'server.csr',
      '-subj',
      '/CN=localhost',
    );
    writeFileSync(join(folder, 'names'), 'subjectAltName=DNS:localhost');
    openssl(
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-days',
      '2',
      '-extfile',
      'names',
      '-out',
      'server.crt',
    );
    authority = readFileSync(join(folder, 'ca.crt'), 'utf8');

    const setup = join(folder, '10-tls.sh');
    const file = (name: string) => readFileSync(join(folder, name), 'utf8');
    writeFileSync(
      setup,
      `#!/bin/sh
set -eu
umask 077
cat > "$PGDATA/server.crt" <<'PEM'
${file('server.crt')}PEM
cat > "$PGDATA/server.key" <<'PEM'
${file('server.key')}PEM
echo "ssl = on" >> "$PGDATA/postgresql.conf"
psql -U postgres -c "CREATE ROLE reader LOGIN PASSWORD 'x'"
`,
    );
    server = await startPostgres({ initScripts: [setup] });
    address = { ...addressOf(server.adminUrl), user: 'reader', password: 'x', host: 'localhost' };
  });
  afterAll(async () => {
    await server.stop();
  });

  const tryWith = async (tls: TlsMode, change: Partial<SourceAddress> = {}) =>
    withSource({ ...address, tls, ...change }, async ({ client }) => {
      const { rows } = await client.query<{ ssl: boolean }>(
        'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
      );
      return rows[0]?.ssl;
    }).catch((error: unknown) => (error as SourceError).code);

  it('encrypts in every mode but disable', async () => {
    expect(await tryWith('disable')).toBe(false);
    expect(await tryWith('require')).toBe(true);
    expect(await tryWith('verify-ca', { authority })).toBe(true);
    expect(await tryWith('verify-full', { authority })).toBe(true);
  });

  it('refuses an unknown authority, and with verify-full another host name', async () => {
    expect(await tryWith('verify-ca')).toBe('tls_failed');
    expect(await tryWith('verify-full')).toBe('tls_failed');
    expect(await tryWith('verify-full', { authority, host: '127.0.0.1' })).toBe('tls_failed');
    expect(await tryWith('verify-ca', { authority, host: '127.0.0.1' })).toBe(true);
  });
});
