import { withdrawnSchema } from '@decoyline/contracts';
import type { CheckReport, Copy, Refresh } from '@decoyline/contracts';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';

import { Progress } from './copies.tsx';
import { call } from '../api/client.ts';
import {
  isRunning,
  useCheck,
  useCopies,
  useRefresh,
  useRefreshes,
  useSourceAction,
} from '../api/queries.ts';
import { ago, day, first } from '../lib/time.ts';
import { many, number, REFRESH_STATES, stepName } from '../lib/words.ts';
import { Field, Loaded, Notice, Problem, Time, Title } from '../ui/parts.tsx';
import { Go, usePlace } from '../ui/place.tsx';

/** Did anything leak in this refresh? (FR-UI-01, FR-CHK-05, blueprint S4) */
export function ProofScreen() {
  const { source } = usePlace();
  const { refresh: asked } = useParams();
  const refreshes = useRefreshes(source.id);
  return (
    <Loaded query={refreshes} page="Proof">
      {(list) => {
        const id = asked ?? list[0]?.id;
        if (id === undefined) {
          return (
            <>
              <Title page="Proof">No refresh yet</Title>
              <Notice>
                Every refresh gets a leak check before anybody can copy it. The result is shown
                here.
              </Notice>
            </>
          );
        }
        return (
          <>
            <One key={id} id={id} latest={id === list[0]?.id} />
            <List refreshes={list} current={id} />
          </>
        );
      }}
    </Loaded>
  );
}

function One({ id, latest }: { id: string; latest: boolean }) {
  const { source } = usePlace();
  const refresh = useRefresh(source.id, id);
  // The report is written when the refresh ends, so it is asked for again then.
  const over = refresh.data !== undefined && !isRunning(refresh.data);
  const check = useCheck(source.id, over ? id : undefined);
  return (
    <Loaded query={refresh} page="Proof">
      {(about) => (
        <>
          <Title
            page="Proof"
            about="Run on every refresh before any copy is made from it."
            action={
              check.data && (
                <a
                  className="alt"
                  href={`/v1/refreshes/${id}/check?download=1`}
                  download={`decoyline-check-${id}.json`}
                >
                  Download report
                </a>
              )
            }
          >
            {`Leak check for ${latest ? 'the latest refresh' : 'an earlier refresh'}`}
          </Title>
          {about.state === 'withdrawn' && (
            <Notice tone="fail" title="This refresh was withdrawn">
              “{about.withdrawn_reason}” Its copies are closed, and nobody can make one from it.
            </Notice>
          )}
          {!over ? (
            <Progress refresh={about} />
          ) : (
            <Loaded query={check}>
              {(report) =>
                report ? <Result refresh={about} report={report} /> : <NoCheck refresh={about} />
              }
            </Loaded>
          )}
          {(about.state === 'released' || about.state === 'retired') && <Withdraw id={id} />}
        </>
      )}
    </Loaded>
  );
}

function NoCheck({ refresh }: { refresh: Refresh }) {
  if (refresh.state === 'cancelled') {
    return <Notice title="This refresh was cancelled">Nothing of it was kept.</Notice>;
  }
  return (
    <Notice tone="fail" title="This refresh failed before its leak check">
      {refresh.error?.step && <>While {stepName(refresh.error.step).toLowerCase()}: </>}
      {refresh.error?.message} Nothing of it was kept, and nobody could connect to it.
    </Notice>
  );
}

const total = (items: readonly { count: number }[]) =>
  items.reduce((sum, { count }) => sum + count, 0);

/** The result first, then its limits, then the numbers behind it. */
function Result({ refresh, report }: { refresh: Refresh; report: CheckReport }) {
  const found = (kind: string) => report.findings.filter((finding) => finding.kind === kind);
  const originals = total(found('original'));
  // Somebody knows better than the check did, so its panel no longer says that all is well.
  const withdrawn = refresh.state === 'withdrawn';
  const waiting = refresh.waiting_columns;
  const lines: [string, ReactNode][] = [
    ['Original values searched for', number(report.originals.searched)],
    ['Matches found', number(originals)],
    ['Texts compared', number(report.values)],
    ['Kept columns scanned for personal data', number(report.columns.kept)],
    ['Columns waiting for review', waiting === 0 ? '0' : `${number(waiting)}, left out`],
    ['Broken links between tables', number(total(found('link')))],
    ['Rows', number(report.rows)],
    ['Rules used', `Version ${refresh.rules_version}`],
  ];
  return (
    <>
      <div className="pf">
        <div className={withdrawn ? 'ok off' : report.passed ? 'ok' : 'ok bad'}>
          <span className="mono" aria-hidden="true" />
          <h2>
            {withdrawn
              ? 'Withdrawn, though the check passed'
              : report.passed
                ? 'No original value found'
                : 'Failed: this refresh wasn’t released'}
          </h2>
          <p>
            {report.passed
              ? report.limits
              : originals > 0
                ? 'The check found original values. The data was deleted, and nobody could connect to it.'
                : 'The check found something that must not be in a copy. The data was deleted, and nobody could connect to it.'}
          </p>
        </div>
        <ul>
          {lines.map(([name, value]) => (
            <li key={name}>
              {name}
              <b>{value}</b>
            </li>
          ))}
        </ul>
      </div>
      {report.findings.length > 0 && <Findings findings={report.findings} />}
      <More title="Names that a reviewer allowed" items={report.allowed}>
        {({ place, count }) => `${place}: ${many(count, 'time')}`}
      </More>
      <More title="Links that are empty in the copy" items={report.emptied_links}>
        {({ table, count }) => `${table}: ${many(count, 'row')}`}
      </More>
      <More title="JSON fields that were taken out" items={report.json_losses}>
        {({ place, values, keys }) =>
          `${place}: ${many(values, 'value')}, ${many(keys, 'field name')}`
        }
      </More>
      <More title="Not in the copy" items={report.left_out}>
        {({ kind, name, reason }) => `${name}, ${kind.toLowerCase()}: ${reason}`}
      </More>
      <More title="Notes" items={report.notes}>
        {(note) => note}
      </More>
    </>
  );
}

const aboutColumn = new Set(['original', 'pattern', 'not_empty']);

function Findings({ findings }: { findings: CheckReport['findings'] }) {
  const { reviewer } = usePlace();
  return (
    <section>
      <h2>What was found, and where</h2>
      <ul className="items">
        {findings.map(({ kind, place, message, count }) => (
          <li key={`${kind} ${place} ${message}`}>
            <div>
              <span className="m">{place}</span>
              <span className="sub">
                {message} {many(count, 'time')}.
              </span>
            </div>
            {reviewer && aboutColumn.has(kind) && (
              <Go path="/columns" more={{ column: place }} className="alt">
                Review this column<span className="vh"> {place}</span>
              </Go>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Lines that are there only when there is something to say. */
function More<T>({
  title,
  items,
  children,
}: {
  title: string;
  items: readonly T[];
  children: (item: T) => string;
}) {
  if (items.length === 0) return null;
  return (
    <details>
      <summary>
        {title} ({number(items.length)})
      </summary>
      <ul className="items">
        {items.map(children).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </details>
  );
}

/** For a leak that somebody found afterwards (FR-CHK-07). */
function Withdraw({ id }: { id: string }) {
  const { source, reviewer } = usePlace();
  const copies = useCopies(source.id);
  const [asking, setAsking] = useState(false);
  const withdraw = useSourceAction(source.id, (reason: string) =>
    call('POST', `/v1/refreshes/${id}/withdraw`, withdrawnSchema, { reason }),
  );
  if (!reviewer) return null;
  const open = ({ state, refresh_id: from }: Copy) =>
    from === id && (state === 'ready' || state === 'requested');
  const count = copies.data?.filter(open).length ?? 0;
  if (!asking) {
    return (
      <div className="acts main">
        <button
          type="button"
          className="alt"
          onClick={() => {
            setAsking(true);
          }}
        >
          Withdraw this refresh
        </button>
      </div>
    );
  }
  return (
    <form
      className="ask-form"
      onSubmit={(event) => {
        event.preventDefault();
        const reason = new FormData(event.currentTarget).get('reason');
        if (typeof reason === 'string') withdraw.mutate(reason);
      }}
    >
      <p>
        <strong>
          {count === 0 ? 'No open copy uses it.' : `${many(count, 'copy', 'copies')} will close.`}
        </strong>{' '}
        Its data is deleted, and nobody can make a copy from it. This can’t be undone.
      </p>
      <Field label="Why?" hint="Name the table and column. Never write a person’s data here.">
        {(names) => <input {...names} name="reason" required maxLength={2000} pattern=".*\S.*" />}
      </Field>
      <div className="acts">
        <button type="submit" className="small" disabled={withdraw.isPending}>
          Withdraw it
        </button>
        <button
          type="button"
          className="small"
          onClick={() => {
            setAsking(false);
          }}
        >
          Cancel
        </button>
      </div>
      <Problem error={withdraw.error} />
    </form>
  );
}

const START = first(day);
const DATA = first(ago);

function List({ refreshes, current }: { refreshes: Refresh[]; current: string }) {
  return (
    <section>
      <h2>Refreshes</h2>
      <table className="stack">
        <caption className="vh">Refreshes, the newest first</caption>
        <thead>
          <tr>
            <th scope="col">Started</th>
            <th scope="col">Result</th>
            <th scope="col">Data from</th>
            <th scope="col" className="n">
              Rows
            </th>
            <th scope="col">By</th>
          </tr>
        </thead>
        <tbody>
          {refreshes.map((refresh) => (
            <tr key={refresh.id}>
              <td data-l="Started">
                <Go path={`/proof/${refresh.id}`} aria-current={refresh.id === current}>
                  <Time at={refresh.created_at} as={START} />
                </Go>
              </td>
              <td data-l="Result">{REFRESH_STATES[refresh.state]}</td>
              <td data-l="Data from">
                {refresh.data_as_of && <Time at={refresh.data_as_of} as={DATA} />}
              </td>
              <td data-l="Rows" className="n">
                {refresh.rows !== null && number(refresh.rows)}
              </td>
              <td data-l="By">{refresh.starter_name ?? 'The schedule'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
