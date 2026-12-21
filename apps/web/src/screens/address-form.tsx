import type { Source } from '@decoyline/contracts';
import type { ReactNode } from 'react';

import { CopyBox, Field } from '../ui/parts.tsx';

const TLS = [
  ['verify-full', 'Check the certificate and the name'],
  ['verify-ca', 'Check the certificate only'],
  ['require', 'Encrypt, without checking who answers'],
  ['disable', 'No encryption, for a private network only'],
] as const;

export interface Address {
  name: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  tls_mode: string;
  tls_authority: string | null;
}

/** Where production is, and the account that reads it (blueprint S6). */
export function AddressForm({
  now,
  hasAuthority = false,
  onSave,
  children,
}: {
  now?: { name: string; address: NonNullable<Source['address']> };
  hasAuthority?: boolean;
  onSave: (address: Address) => void;
  /** The button. */
  children: ReactNode;
}) {
  const address = now?.address;
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => {
          const value = form.get(name);
          return typeof value === 'string' ? value : '';
        };
        onSave({
          name: text('name'),
          host: text('host'),
          port: Number(text('port')),
          database: text('database'),
          username: text('username'),
          password: text('password'),
          tls_mode: text('tls_mode'),
          tls_authority: text('tls_authority').trim() || null,
        });
      }}
    >
      <Field label="Name" hint="As people here call it, such as shop_production.">
        {(names) => (
          <input {...names} name="name" required maxLength={100} defaultValue={now?.name} />
        )}
      </Field>
      <div className="row">
        <Field label="Host" hint="A replica if you have one: it spares production.">
          {(names) => (
            <input
              {...names}
              name="host"
              required
              maxLength={253}
              spellCheck={false}
              defaultValue={address?.host}
            />
          )}
        </Field>
        <Field label="Port">
          {(names) => (
            <input
              {...names}
              name="port"
              type="number"
              min={1}
              max={65_535}
              required
              defaultValue={address?.port ?? 5432}
            />
          )}
        </Field>
      </div>
      <Field label="Database">
        {(names) => (
          <input
            {...names}
            name="database"
            required
            maxLength={63}
            spellCheck={false}
            defaultValue={address?.database}
          />
        )}
      </Field>
      <div className="row">
        <Field label="User">
          {(names) => (
            <input
              {...names}
              name="username"
              required
              maxLength={63}
              autoComplete="off"
              spellCheck={false}
              defaultValue={address?.username}
            />
          )}
        </Field>
        <Field
          label="Password"
          {...(now && { hint: 'Type it again: it belongs to this address, and we never show it.' })}
        >
          {(names) => (
            <input
              {...names}
              name="password"
              type="password"
              required
              maxLength={1000}
              autoComplete="new-password"
            />
          )}
        </Field>
      </div>
      <Field label="TLS">
        {(names) => (
          <select {...names} name="tls_mode" defaultValue={address?.tls_mode ?? 'verify-full'}>
            {TLS.map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </select>
        )}
      </Field>
      <details>
        <summary>A certificate authority of your own</summary>
        <Field
          label="Its certificate"
          hint={
            hasAuthority
              ? 'There is one now. Leave this empty to go back to the public ones.'
              : 'In PEM form. Needed when the certificate of the server isn’t from a public authority.'
          }
        >
          {(names) => (
            <textarea
              {...names}
              name="tls_authority"
              rows={4}
              maxLength={20_000}
              spellCheck={false}
            />
          )}
        </Field>
      </details>
      {children}
    </form>
  );
}

const READER = `CREATE ROLE decoyline_reader LOGIN PASSWORD '…' CONNECTION LIMIT 5;
GRANT pg_read_all_data TO decoyline_reader;
-- only if tables use row-level security:
ALTER ROLE decoyline_reader BYPASSRLS;`;

export function ReaderAccount() {
  return (
    <section className="aside">
      <h2>An account that can only read</h2>
      <p>
        Run this in production as an administrator, with a password of your own. An account that can
        write is refused.
      </p>
      <CopyBox text={READER} label="the SQL for a read-only account" />
    </section>
  );
}
