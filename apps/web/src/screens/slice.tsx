import { planSchema, sliceSchema } from '@decoyline/contracts';
import type { Link, PlanAnswer, Slice, Table } from '@decoyline/contracts';
import { useState } from 'react';

import { AddLink, TableLinks } from './links.tsx';
import { call } from '../api/client.ts';
import { useLinks, usePlans, useSlice, useSourceAction, useTables } from '../api/queries.ts';
import { positionOf, POSITIONS, readShare, shareAt } from '../lib/share.ts';
import { ago } from '../lib/time.ts';
import { branches, tableName, walked, why } from '../lib/tree.ts';
import type { PlanResult } from '../lib/tree.ts';
import { bytes, many, number, percent } from '../lib/words.ts';
import { Field, Loaded, Notice, Problem, Time, Title } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

/** How much data do we take? (FR-UI-01, FR-SLC, blueprint S3) */
export function SliceScreen() {
  const { source } = usePlace();
  const slice = useSlice(source.id);
  const tables = useTables(source.id);
  const links = useLinks(source.id);
  const plans = usePlans(source.id);
  return (
    <Loaded query={slice} page="Slice">
      {(saved) => (
        <Loaded query={tables} page="Slice">
          {(all) => (
            <Loaded query={links} page="Slice">
              {(joins) => (
                <Loaded query={plans} page="Slice">
                  {(counts) => (
                    <SliceForm saved={saved} tables={all} links={joins} plans={counts} />
                  )}
                </Loaded>
              )}
            </Loaded>
          )}
        </Loaded>
      )}
    </Loaded>
  );
}

const USUAL_SHARE = 2;
const USUAL_ROWS = 50_000_000;

/** Whether the last count is about another slice than the one that is saved. */
function hasChanged(result: PlanResult, saved: NonNullable<Slice>, links: Link[]): boolean {
  if (tableName(result.root) !== saved.root || result.share !== saved.share) return true;
  return links.some((link) => {
    const before = walked(result, link);
    return link.mode === null ? before?.chosen === true : before?.mode !== link.mode;
  });
}

function SliceForm({
  saved,
  tables,
  links,
  plans,
}: {
  saved: Slice;
  tables: Table[];
  links: Link[];
  plans: PlanAnswer[];
}) {
  const { source } = usePlace();
  const [root, setRoot] = useState(saved?.root_table_id ?? '');
  const [text, setText] = useState(String(saved?.share ?? USUAL_SHARE));
  const [rowLimit, setRowLimit] = useState(String(saved?.row_limit ?? USUAL_ROWS));
  // Null: nothing typed, so the keys of before stay.
  const [keys, setKeys] = useState<string | null>(null);
  const share = readShare(text);
  const usable = tables.filter(
    ({ problem, key_columns: key }) => problem === null && key.length > 0,
  );
  const table = tables.find(({ id }) => id === root);
  const running = plans.find(({ state }) => state === 'queued' || state === 'running');
  const last = plans.find(({ state }) => state === 'done');
  const failed = plans[0]?.state === 'failed' ? plans[0] : undefined;
  const isEdited =
    !saved ||
    saved.root_table_id !== root ||
    saved.share !== share ||
    String(saved.row_limit) !== rowLimit ||
    keys !== null;

  const count = useSourceAction(source.id, async () => {
    if (isEdited) {
      await call('PUT', `/v1/sources/${source.id}/slice`, sliceSchema, {
        root_table_id: root,
        share,
        row_limit: Number(rowLimit),
        ...(keys !== null && { always_include: readKeys(keys) }),
      });
      setKeys(null);
    }
    await call('POST', `/v1/sources/${source.id}/plans`, planSchema);
  });

  return (
    <>
      <Title
        page="Slice"
        about="Everything that belongs to the chosen rows comes with them, so no link is broken."
      >
        {table ? `Take a slice of ${table.name}` : 'Take a slice'}
      </Title>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (share !== null && root !== '') count.mutate(undefined);
        }}
      >
        <Field
          label="Start from"
          hint="The table your other data belongs to, such as customers or accounts."
        >
          {(names) => (
            <select
              {...names}
              required
              value={root}
              onChange={(event) => {
                setRoot(event.target.value);
                setKeys(null);
              }}
            >
              <option value="" disabled>
                Choose a table
              </option>
              {usable.map((one) => (
                <option key={one.id} value={one.id}>
                  {tableName(one)}, about {many(one.row_estimate, 'row')}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="sl">
          <label htmlFor="share">Share of {table?.name ?? 'its rows'}</label>
          <input
            type="range"
            aria-label="Share, as a slider"
            min={0}
            max={POSITIONS}
            step={10}
            value={positionOf(share ?? USUAL_SHARE)}
            aria-valuetext={percent(share ?? USUAL_SHARE)}
            onChange={(event) => {
              setText(String(shareAt(Number(event.target.value))));
            }}
          />
          <span className="big">
            <input
              id="share"
              inputMode="decimal"
              value={text}
              size={4}
              aria-invalid={share === null}
              aria-describedby={share === null ? 'share-wrong' : undefined}
              onChange={(event) => {
                setText(event.target.value);
              }}
            />
            %
          </span>
        </div>
        {share === null && (
          <p className="wrong" id="share-wrong">
            Choose between 0.1 and 100.
          </p>
        )}
        <details>
          <summary>Always include, and the row limit</summary>
          <Field
            label="Rows that are always in the slice"
            hint={
              <>
                One key per line
                {table && table.key_columns.length > 1 && ', its parts separated by commas'}, such
                as the id of a test account. We keep them sealed, and never show them again.
                {saved && saved.always_include > 0 && keys === null && (
                  <> {many(saved.always_include, 'row')} now. What you type replaces them.</>
                )}
              </>
            }
          >
            {(names) => (
              <textarea
                {...names}
                rows={3}
                value={keys ?? ''}
                onChange={(event) => {
                  setKeys(event.target.value);
                }}
              />
            )}
          </Field>
          {saved && saved.always_include > 0 && (
            <button
              type="button"
              className="small"
              onClick={() => {
                setKeys('');
              }}
            >
              Take them all out
            </button>
          )}
          {keys === '' && saved && saved.always_include > 0 && (
            <p role="status">They are taken out when you count the rows.</p>
          )}
          <Field label="Stop when the slice has more rows than">
            {(names) => (
              <input
                {...names}
                inputMode="numeric"
                pattern="[1-9][0-9]*"
                required
                value={rowLimit}
                onChange={(event) => {
                  setRowLimit(event.target.value);
                }}
              />
            )}
          </Field>
        </details>
        <div className="acts main">
          <button
            type="submit"
            className="go"
            disabled={count.isPending || running !== undefined || share === null || root === ''}
          >
            {isEdited ? 'Save and count the rows' : 'Count the rows'}
          </button>
          {running && (
            <span role="status">
              Counting in production, without copying. This page shows the result.
            </span>
          )}
        </div>
      </form>
      <Problem error={count.error} still="The last count is still below." />
      {failed && !running && (
        <Notice tone="fail" title="The rows couldn’t be counted">
          {failed.error}
        </Notice>
      )}
      {last?.result ? (
        <Counted
          result={last.result}
          at={last.finished_at ?? last.created_at}
          old={!saved || isEdited || hasChanged(last.result, saved, links)}
          links={links}
          tables={tables}
        />
      ) : (
        !running && saved && <p className="s">Nothing was counted yet.</p>
      )}
      <AddLink tables={tables} />
    </>
  );
}

const readKeys = (text: string): string[][] | null => {
  const rows = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => line.split(',').map((part) => part.trim()));
  return rows.length === 0 ? null : rows;
};

/** What the last plan found. Counted in production, never multiplied (FR-SLC-07). */
function Counted({
  result,
  at,
  old,
  links,
  tables,
}: {
  result: PlanResult;
  at: string;
  old: boolean;
  links: Link[];
  tables: Table[];
}) {
  const [open, setOpen] = useState<string | null>(null);
  const known = result.tables.reduce((sum, { estimate }) => sum + Math.max(0, estimate), 0);
  return (
    <>
      <p className="lead">
        <strong>{many(result.rows, 'row')} in a copy</strong>, out of about {number(known)}. The
        master takes about {bytes(result.bytes)}. Counted <Time at={at} as={ago} />.
      </p>
      {old && (
        <Notice title="The slice changed since">
          These numbers are of the slice before. Count the rows again to see the new ones.
        </Notice>
      )}
      <Notes title="The refresh would stop" tone="fail" notes={result.problems} />
      <Notes title="Good to know" tone="plain" notes={result.warnings} />
      <div className="tree">
        {branches(result).map(({ table, level }) => {
          const name = tableName(table);
          const of = Math.max(table.estimate, table.rows);
          const id = tables.find((one) => tableName(one) === name)?.id;
          const own = links.filter(
            (link) => link.child_table_id === id || link.parent_table_id === id,
          );
          const isOpen = open === name;
          return (
            <div key={name}>
              <div className="nm" style={{ '--l': level } as React.CSSProperties}>
                {own.length > 0 ? (
                  <button
                    type="button"
                    className="fold"
                    aria-expanded={isOpen}
                    onClick={() => {
                      setOpen(isOpen ? null : name);
                    }}
                  >
                    <b className="m">{table.name}</b>
                  </button>
                ) : (
                  <b className="m">{table.name}</b>
                )}
                <span>{why(table)}</span>
              </div>
              <div className="bx" aria-hidden="true">
                <i style={{ width: `${of > 0 ? (table.rows / of) * 100 : 0}%` }} />
              </div>
              <div className="n">
                {number(table.rows)} <span className="s">of about {number(of)}</span>
              </div>
              {isOpen && <TableLinks links={own} result={result} />}
            </div>
          );
        })}
      </div>
      {result.most_rows_through !== null && (
        <p className="s">
          Most rows come through <span className="m">{result.most_rows_through}</span>. Cutting or
          loosening that link makes the slice smaller.
        </p>
      )}
      {result.left_out.length > 0 && (
        <details>
          <summary>{many(result.left_out.length, 'object')} left out of copies</summary>
          <ul className="items">
            {result.left_out.map(({ kind, name, reason }) => (
              <li key={`${kind} ${name}`}>
                <span className="m">{name}</span> <span className="s">{kind.toLowerCase()}</span>
                <span className="sub">{reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function Notes({
  title,
  tone,
  notes,
}: {
  title: string;
  tone: 'fail' | 'plain';
  notes: PlanResult['problems'];
}) {
  if (notes.length === 0) return null;
  return (
    <Notice tone={tone} title={title}>
      <ul>
        {notes.map(({ code, message }) => (
          <li key={`${code} ${message}`}>{message}</li>
        ))}
      </ul>
    </Notice>
  );
}
