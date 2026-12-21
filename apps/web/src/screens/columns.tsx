import { rulesSavedSchema } from '@decoyline/contracts';
import type { Column, Table } from '@decoyline/contracts';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

import { ColumnRow } from './column-row.tsx';
import { Definitions } from './definitions.tsx';
import { TogetherList } from './together.tsx';
import { call } from '../api/client.ts';
import { useColumns, useObjects, useSource, useSourceAction, useTables } from '../api/queries.ts';
import { asItIs, isWaiting } from '../lib/columns.ts';
import type { Decision } from '../lib/columns.ts';
import { many } from '../lib/words.ts';
import { Loaded, Notice, Problem, Title } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

/** What is personal, and what happens to it? (FR-UI-01, FR-COL, blueprint S2) */
export function ColumnsScreen() {
  const { source } = usePlace();
  const tables = useTables(source.id);
  const columns = useColumns(source.id);
  return (
    <Loaded query={tables} page="Columns">
      {(all) => (
        <Loaded query={columns} page="Columns">
          {(list) => <Columns tables={all} columns={list} />}
        </Loaded>
      )}
    </Loaded>
  );
}

const MOST_AT_ONCE = 1000;

interface Last {
  /** `email is masked now.` */
  says: string;
  undo: Decision[];
}

/** Sends decisions, and remembers how to take the last ones back. */
export interface Decide {
  busy: boolean;
  /** `done` runs when they are saved. */
  run: (decisions: Decision[], says: string, done?: () => void) => void;
}

function useDecide(columns: readonly Column[]) {
  const { source } = usePlace();
  const [last, setLast] = useState<Last | null>(null);
  const save = useSourceAction(source.id, async (rules: Decision[]) => {
    for (let from = 0; from < rules.length; from += MOST_AT_ONCE) {
      await call('POST', `/v1/sources/${source.id}/column-rules`, rulesSavedSchema, {
        rules: rules.slice(from, from + MOST_AT_ONCE),
      });
    }
  });
  const run: Decide['run'] = (decisions, says, done) => {
    const wanted = new Set(decisions.map(({ column_id: id }) => id));
    const undo = columns.filter(({ id }) => wanted.has(id)).map(asItIs);
    setLast(null);
    save.mutate(decisions, {
      onSuccess: () => {
        setLast({ says, undo });
        done?.();
      },
    });
  };
  const undo = () => {
    if (!last) return;
    const { undo: before } = last;
    setLast(null);
    save.mutate(before, {
      onSuccess: () => {
        setLast({ says: 'It is as it was before.', undo: [] });
      },
    });
  };
  return { decide: { busy: save.isPending, run }, last, undo, error: save.error };
}

/** The title is the work left. */
const workLeft = (waiting: number, thing: string, which = '') =>
  waiting === 0
    ? `Every ${thing} has a decision`
    : `${many(waiting, which + thing)} ${waiting === 1 ? 'needs' : 'need'} a decision`;

function Columns({ tables, columns }: { tables: Table[]; columns: Column[] }) {
  const { source, reviewer } = usePlace();
  const { data: about } = useSource(source.id);
  const objects = useObjects(source.id, reviewer);
  const [query, setQuery] = useSearchParams();
  const { decide, last, undo, error } = useDecide(columns);
  const definitions = reviewer && query.get('list') === 'definitions';
  const undecided = objects.data?.filter(({ rule }) => !rule?.current).length ?? 0;
  const waiting = columns.filter(isWaiting).length;
  const isNew = about?.latest_refresh != null;

  const show = (change: Record<string, string | null>) => {
    const next = new URLSearchParams(query);
    for (const [name, value] of Object.entries(change)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    setQuery(next, { replace: true });
  };

  return (
    <>
      <Title
        page="Columns"
        about="A column nobody has reviewed is left out of every copy. Nothing new slips through."
      >
        {definitions
          ? workLeft(undecided, 'definition')
          : workLeft(waiting, 'column', isNew ? 'new ' : '')}
      </Title>
      {reviewer && (objects.data?.length ?? 0) > 0 && (
        <div className="lists" role="group" aria-label="What to show">
          <button
            type="button"
            aria-pressed={!definitions}
            onClick={() => {
              show({ list: null });
            }}
          >
            Columns
          </button>
          <button
            type="button"
            aria-pressed={definitions}
            onClick={() => {
              show({ list: 'definitions' });
            }}
          >
            Definitions{undecided > 0 && <i>{undecided}</i>}
          </button>
        </div>
      )}
      {/* Always there, so a screen reader hears what changes in it. */}
      <div className="said" role="status">
        {last && !definitions && (
          <p>
            {last.says}{' '}
            {last.undo.length > 0 && (
              <button type="button" className="small" onClick={undo} disabled={decide.busy}>
                Undo
              </button>
            )}
          </p>
        )}
      </div>
      <Problem error={error} still="Nothing was changed." />
      {definitions ? (
        <Loaded query={objects}>{(list) => <Definitions objects={list} />}</Loaded>
      ) : (
        <>
          {reviewer && waiting > 0 && <TogetherList columns={columns} decide={decide} />}
          <ByTable tables={tables} columns={columns} decide={decide} query={query} show={show} />
        </>
      )}
    </>
  );
}

/** A list this long needs a way to find a name in it. */
const MANY_TABLES = 10;

function ByTable({
  tables,
  columns,
  decide,
  query,
  show,
}: {
  tables: Table[];
  columns: Column[];
  decide: Decide;
  query: URLSearchParams;
  show: (change: Record<string, string | null>) => void;
}) {
  const [search, setSearch] = useState('');
  // `public.` before every name says nothing when it is the only schema.
  const schemas = new Set(tables.map(({ schema }) => schema));
  const nameOf = ({ schema, name }: Table) => (schemas.size > 1 ? `${schema}.${name}` : name);

  // From Proof: `?column=crm.customers.email`.
  const wanted = query.get('column');
  const asked = columns.find(({ table, name }) => `${table}.${name}` === wanted);
  const tableId = asked?.table_id ?? query.get('table');
  const first = tables.find(({ waiting }) => waiting > 0) ?? tables[0];
  // The first one is chosen once: deciding its last column must not turn the page.
  const [start] = useState(first?.id);
  const table = tables.find(({ id }) => id === (tableId ?? start)) ?? first;

  // On a phone the list scrolls sideways, and the chosen table has to be in it.
  const list = useRef<HTMLUListElement>(null);
  const shownId = table?.id;
  useEffect(() => {
    const button = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    list.current?.scrollTo({ left: (button?.offsetLeft ?? 0) - 40 });
  }, [shownId]);

  const words = search.trim().toLowerCase();
  const matches = (one: Table) =>
    nameOf(one).toLowerCase().includes(words) ||
    columns.some(({ table_id: id, name }) => id === one.id && name.toLowerCase().includes(words));
  const listed = words === '' ? tables : tables.filter(matches);

  if (!table) return <Notice>This database has no tables that its account can read.</Notice>;
  return (
    <div className="cols">
      <div>
        {tables.length > MANY_TABLES && (
          <input
            type="search"
            className="find"
            aria-label="Find a table or a column"
            placeholder="Find a table or column"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
        )}
        <ul className="tl" aria-label="Tables" ref={list}>
          {listed.map((one) => (
            <li key={one.id}>
              <button
                type="button"
                aria-current={one.id === table.id}
                onClick={() => {
                  show({ table: one.id, column: null });
                }}
              >
                {nameOf(one)}
                {one.waiting > 0 && (
                  <i>
                    {one.waiting}
                    <span className="vh"> to decide</span>
                  </i>
                )}
              </button>
            </li>
          ))}
          {listed.length === 0 && <li className="s">No table or column has this in its name.</li>}
        </ul>
      </div>
      <div>
        {table.problem !== null && (
          <Notice title="This table can’t be copied">{table.problem}</Notice>
        )}
        <TableColumns
          key={table.id}
          name={nameOf(table)}
          columns={columns.filter(({ table_id: id }) => id === table.id)}
          decide={decide}
          asked={asked?.id}
        />
      </div>
    </div>
  );
}

function TableColumns({
  name,
  columns,
  decide,
  asked,
}: {
  name: string;
  columns: Column[];
  decide: Decide;
  asked: string | undefined;
}) {
  const body = useRef<HTMLTableElement>(null);
  useEffect(() => {
    if (asked === undefined) return;
    body.current?.querySelector('.open')?.scrollIntoView({ block: 'center' });
  }, [asked]);
  return (
    <table className="stack" ref={body}>
      <caption className="vh">Columns of {name}</caption>
      <thead>
        <tr>
          <th scope="col">Column</th>
          <th scope="col">What copies show</th>
          <th scope="col">State</th>
          <th scope="col">
            <span className="vh">Details</span>
          </th>
        </tr>
      </thead>
      {columns.map((column) => (
        <ColumnRow
          key={column.id}
          column={column}
          others={columns}
          decide={decide}
          startOpen={column.id === asked}
        />
      ))}
    </table>
  );
}
