import { linkSchema } from '@decoyline/contracts';
import type { Link, Table } from '@decoyline/contracts';
import { useState } from 'react';

import { call, send } from '../api/client.ts';
import { useColumns, useSourceAction } from '../api/queries.ts';
import { tableName, walked } from '../lib/tree.ts';
import type { PlanResult } from '../lib/tree.ts';
import { Confirm, Field, Problem } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

const MODES = [
  ['', 'As we suggest'],
  ['follow', 'Follow: rows that point here come too'],
  ['required', 'Always bring: what a row points at comes too'],
  ['soft', 'Only if present: otherwise empty'],
  ['cut', 'Cut: always empty'],
] as const;

const SHORT: Readonly<Record<NonNullable<Link['mode']>, string>> = {
  follow: 'follow',
  required: 'always bring',
  soft: 'only if present',
  cut: 'cut',
};

const columnsOf = (names: string[]) => (names.length === 1 ? names[0] : `(${names.join(', ')})`);

/** The links of one table, each with how the slice walks it (FR-SLC-06). */
export function TableLinks({ links, result }: { links: Link[]; result: PlanResult }) {
  return (
    <ul className="links">
      {links.map((link) => (
        <LinkRow key={link.id} link={link} before={walked(result, link)} />
      ))}
    </ul>
  );
}

function LinkRow({ link, before }: { link: Link; before: ReturnType<typeof walked> }) {
  const { source } = usePlace();
  const decide = useSourceAction(source.id, (mode: string) =>
    call('PUT', `/v1/links/${link.id}/rule`, linkSchema, { mode: mode === '' ? null : mode }),
  );
  const remove = useSourceAction(source.id, () => send('DELETE', `/v1/links/${link.id}`));
  const suggested = before && !before.chosen ? SHORT[before.mode] : undefined;
  const name = `${link.child}.${columnsOf(link.child_columns) ?? ''}`;
  return (
    <li>
      <span>
        <span className="m">{name}</span> points at <span className="m">{link.parent}</span>
        {link.only_when && (
          <span className="sub">
            Only where {link.only_when.column} is “{link.only_when.equals}”
          </span>
        )}
        {!link.nullable && <span className="sub">It can’t be empty, so it can’t be cut.</span>}
        {!link.indexed && (
          <span className="sub">Without an index: following it reads the whole table.</span>
        )}
      </span>
      <select
        aria-label={`How the slice uses ${name}`}
        value={link.mode ?? ''}
        disabled={decide.isPending}
        onChange={(event) => {
          decide.mutate(event.target.value);
        }}
      >
        {MODES.filter(([mode]) => link.nullable || (mode !== 'soft' && mode !== 'cut')).map(
          ([mode, words]) => (
            <option key={mode} value={mode}>
              {mode === '' && suggested ? `${words}: ${suggested}` : words}
            </option>
          ),
        )}
      </select>
      {!link.declared && (
        <Confirm
          label="Remove"
          ask="Forget this link?"
          yes="Remove it"
          busy={remove.isPending}
          run={() => {
            remove.mutate(undefined);
          }}
        />
      )}
      <Problem error={decide.error ?? remove.error} />
    </li>
  );
}

/** A link the database doesn't declare, such as `subject_type` and `subject_id` (FR-SLC-05). */
export function AddLink({ tables }: { tables: Table[] }) {
  const { source } = usePlace();
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState(0);
  const add = useSourceAction(source.id, (body: Record<string, unknown>) =>
    call('POST', `/v1/sources/${source.id}/links`, linkSchema, body),
  );
  return (
    <details
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary>Add a link the database doesn’t declare</summary>
      {open && (
        <LinkForm
          key={round}
          tables={tables}
          busy={add.isPending}
          onAdd={(body) => {
            add.mutate(body, {
              onSuccess: () => {
                setRound(round + 1);
              },
            });
          }}
        />
      )}
      {add.isSuccess && <p role="status">The link was added. Count the rows to see its effect.</p>}
      <Problem error={add.error} />
    </details>
  );
}

function LinkForm({
  tables,
  busy,
  onAdd,
}: {
  tables: Table[];
  busy: boolean;
  onAdd: (body: Record<string, unknown>) => void;
}) {
  const { source } = usePlace();
  const { data: columns = [] } = useColumns(source.id);
  const [child, setChild] = useState('');
  const [parent, setParent] = useState('');
  const keyed = tables.filter(({ key_columns: key }) => key.length > 0);
  const key = tables.find(({ id }) => id === parent)?.key_columns ?? [];
  const inChild = columns.filter(({ table_id: id }) => id === child);
  const tableField = (
    label: string,
    value: string,
    list: Table[],
    onChange: (id: string) => void,
  ) => (
    <Field label={label}>
      {(names) => (
        <select
          {...names}
          required
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        >
          <option value="" disabled>
            Choose a table
          </option>
          {list.map((one) => (
            <option key={one.id} value={one.id}>
              {tableName(one)}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
  const columnOptions = inChild.map(({ id, name }) => (
    <option key={id} value={name}>
      {name}
    </option>
  ));
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => {
          const value = form.get(name);
          return typeof value === 'string' ? value : '';
        };
        const column = text('when');
        onAdd({
          child_table_id: child,
          child_columns: key.map((_, i) => text(`column-${i}`)),
          parent_table_id: parent,
          parent_columns: key,
          only_when: column === '' ? null : { column, equals: text('equals') },
        });
      }}
    >
      <div className="row">
        {tableField('Rows of', child, tables, setChild)}
        {tableField('point at', parent, keyed, setParent)}
      </div>
      {child !== '' && key.length > 0 && (
        <div className="row">
          {key.map((name, i) => (
            <Field key={name} label={`Column that holds ${name}`}>
              {(names) => (
                <select {...names} name={`column-${i}`} required defaultValue="">
                  <option value="" disabled>
                    Choose a column
                  </option>
                  {columnOptions}
                </select>
              )}
            </Field>
          ))}
          <Field label="Only where this column (optional)">
            {(names) => (
              <select {...names} name="when" defaultValue="">
                <option value="">Every row</option>
                {columnOptions}
              </select>
            )}
          </Field>
          <Field label="is exactly">
            {(names) => <input {...names} name="equals" maxLength={500} />}
          </Field>
        </div>
      )}
      <button type="submit" className="small" disabled={busy}>
        Add the link
      </button>
    </form>
  );
}
