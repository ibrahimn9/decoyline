import { copySchema, nextRun, parseCron, refreshDetailSchema } from '@decoyline/contracts';
import type { Copy, Refresh, Source } from '@decoyline/contracts';
import { useState } from 'react';

import { CopyRow } from './copy-row.tsx';
import { FirstSteps } from './first-steps.tsx';
import { Pond } from './pond.tsx';
import { call, hasCode } from '../api/client.ts';
import {
  isRunning,
  useCopies,
  useRefresh,
  useRefreshes,
  useSource,
  useSourceAction,
} from '../api/queries.ts';
import { useNow } from '../lib/hooks.ts';
import { ago, day } from '../lib/time.ts';
import { copyName, many, stepName } from '../lib/words.ts';
import { Loaded, Notice, Problem, Time, Title } from '../ui/parts.tsx';
import { Go, usePlace } from '../ui/place.tsx';

/** Where is my database, and is it fresh? (FR-UI-01, blueprint S1) */
export function CopiesScreen() {
  const place = usePlace();
  const source = useSource(place.source.id);
  const refreshes = useRefreshes(place.source.id);
  const copies = useCopies(place.source.id);
  // Shown once, and only in this page's memory (FR-CPY-02).
  const [passwords, setPasswords] = useState<ReadonlyMap<string, string>>(new Map());
  const showPassword = ({ id, connection }: Copy) => {
    if (connection.password === undefined) return;
    setPasswords(new Map(passwords).set(id, connection.password));
  };
  return (
    <Loaded query={source} page="Copies">
      {(about) => (
        <Loaded query={refreshes} page="Copies">
          {(list) => (
            <Loaded query={copies} page="Copies">
              {(owned) => (
                <Copies
                  source={about}
                  refreshes={list}
                  copies={owned}
                  passwords={passwords}
                  onPassword={showPassword}
                />
              )}
            </Loaded>
          )}
        </Loaded>
      )}
    </Loaded>
  );
}

function Copies({
  source,
  refreshes,
  copies,
  passwords,
  onPassword,
}: {
  source: Source;
  refreshes: Refresh[];
  copies: Copy[];
  passwords: ReadonlyMap<string, string>;
  onPassword: (copy: Copy) => void;
}) {
  const { source: here } = usePlace();
  const released = refreshes.find(({ state }) => state === 'released');
  const title = `Copies of ${here.name}`;
  if (!released && copies.length === 0) {
    return (
      <>
        <Title page="Copies">{title}</Title>
        <FirstSteps source={source} refreshes={refreshes} />
      </>
    );
  }
  return (
    <>
      <Title
        page="Copies"
        about="Fresh copies ride high. They sink as they age, and go under when they expire."
        action={<NewCopy copies={copies} hasData={Boolean(released)} onMade={onPassword} />}
      >
        {title}
      </Title>
      <RefreshLine source={source} refreshes={refreshes} released={released} />
      <Pond copies={copies} />
      {copies.length === 0 ? (
        <p>No copies yet. The main button makes one, and you get its address at once.</p>
      ) : (
        <table className="stack">
          <caption className="vh">Copies of {here.name}</caption>
          <thead>
            <tr>
              <th scope="col">Copy</th>
              <th scope="col">For</th>
              <th scope="col">Age</th>
              <th scope="col" className="n">
                Rows
              </th>
              <th scope="col">Leak check</th>
              <th scope="col">
                <span className="vh">Details</span>
              </th>
            </tr>
          </thead>
          {copies.map((copy) => (
            <CopyRow
              key={copy.id}
              copy={copy}
              password={passwords.get(copy.id)}
              onPassword={onPassword}
              newerData={
                Boolean(released && copy.refresh_id !== released.id) && copy.state === 'ready'
              }
            />
          ))}
        </table>
      )}
    </>
  );
}

/** One click, with no form: the rules were already decided (flow A). */
function NewCopy({
  copies,
  hasData,
  onMade,
}: {
  copies: Copy[];
  hasData: boolean;
  onMade: (copy: Copy) => void;
}) {
  const { session, source } = usePlace();
  const make = useSourceAction(source.id, async () => {
    const taken = new Set(copies.map(({ name }) => name));
    // Copies of others aren't in the list, so a name can be in use all the same.
    for (let skip = 0; ; skip += 1) {
      try {
        const name = copyName(session.person.name, taken, skip);
        return await call('POST', `/v1/sources/${source.id}/copies`, copySchema, { name });
      } catch (error) {
        if (!hasCode(error, 'name_in_use') || skip >= 20) throw error;
      }
    }
  });
  return (
    <div className="hd-act">
      <button
        type="button"
        className="go"
        disabled={make.isPending || !hasData}
        onClick={() => {
          make.mutate(undefined, { onSuccess: onMade });
        }}
      >
        Get a fresh copy
      </button>
      {make.isError && <Problem error={make.error} still="Your other copies still work." />}
    </div>
  );
}

/** How old the data is, what runs now, and what comes next. */
function RefreshLine({
  source,
  refreshes,
  released,
}: {
  source: Source;
  refreshes: Refresh[];
  released: Refresh | undefined;
}) {
  const { reviewer } = usePlace();
  const [latest] = refreshes;
  const running = latest && isRunning(latest) ? latest : undefined;
  return (
    <div className="line">
      {latest?.state === 'failed' && <FailedRefresh refresh={latest} works={Boolean(released)} />}
      {latest?.state === 'withdrawn' && (
        <Notice
          tone="fail"
          title="The latest refresh was withdrawn"
          action={
            <Go path={`/proof/${latest.id}`} className="alt">
              See why
            </Go>
          }
        >
          {latest.withdrawn_reason} Its copies are closed.
        </Notice>
      )}
      {running ? (
        <Progress refresh={running} />
      ) : (
        <p className="s refresh">
          <span>
            {released?.data_as_of ? (
              <>
                Data from <Time at={released.data_as_of} as={ago} />.
              </>
            ) : (
              'There is no checked data to copy.'
            )}{' '}
            <NextRefresh schedule={source.schedule} />
          </span>
          {reviewer && <RefreshNow />}
        </p>
      )}
    </div>
  );
}

export function NextRefresh({ schedule }: { schedule: string | null }) {
  const now = useNow();
  if (schedule === null) return <>Refreshes are started by hand.</>;
  const next = nextRun(parseCron(schedule), new Date(now));
  return next ? (
    <>
      Next refresh <Time at={next.toISOString()} as={day} />.
    </>
  ) : null;
}

export function RefreshNow({ main = false }: { main?: boolean }) {
  const { source } = usePlace();
  const start = useSourceAction(source.id, () =>
    call('POST', `/v1/sources/${source.id}/refreshes`, refreshDetailSchema),
  );
  return (
    <>
      <button
        type="button"
        className={main ? 'go' : 'alt'}
        disabled={start.isPending}
        onClick={() => {
          start.mutate(undefined);
        }}
      >
        {main ? 'Start the first refresh' : 'Refresh now'}
      </button>
      {start.isError && <Problem error={start.error} />}
    </>
  );
}

/** What a refresh is doing: the step in words, tables done and rows copied (FR-REF-03). */
export function Progress({ refresh }: { refresh: Refresh }) {
  const { source, reviewer } = usePlace();
  const { data } = useRefresh(source.id, refresh.id);
  const now = data ?? refresh;
  const cancel = useSourceAction(source.id, () =>
    call('POST', `/v1/refreshes/${refresh.id}/cancel`, refreshDetailSchema),
  );
  const tables = data?.tables ?? [];
  const chosen = tables.reduce((sum, table) => sum + table.rows_chosen, 0);
  const loaded = tables.reduce((sum, table) => sum + table.rows_loaded, 0);
  const done = tables.filter((table) => table.rows_loaded >= table.rows_chosen).length;
  return (
    <div className="run">
      <p role="status">
        <strong>A refresh is running.</strong>{' '}
        {now.cancel_requested ? 'Cancelling' : stepName(now.step)}…
      </p>
      {chosen > 0 && (
        <>
          <progress max={chosen} value={loaded} aria-label="Rows copied" />
          <p className="s">
            {done} of {many(tables.length, 'table')}, {loaded.toLocaleString('en-US')} of{' '}
            {many(chosen, 'row')}
          </p>
        </>
      )}
      {reviewer && (
        <button
          type="button"
          className="alt"
          disabled={now.cancel_requested || cancel.isPending}
          onClick={() => {
            cancel.mutate(undefined);
          }}
        >
          Cancel the refresh
        </button>
      )}
      <Problem error={cancel.error} />
    </div>
  );
}

/** What failed in one sentence, what still works, and the one place to look (flow D). */
export function FailedRefresh({ refresh, works }: { refresh: Refresh; works: boolean }) {
  const { reviewer } = usePlace();
  return (
    <Notice
      tone="fail"
      title={
        refresh.check_passed === false
          ? 'The latest refresh didn’t pass its leak check'
          : 'The latest refresh failed'
      }
      action={
        <Go path={`/proof/${refresh.id}`} className="alt">
          {reviewer ? 'See what to do' : 'See why'}
        </Go>
      }
    >
      {refresh.error?.message} {works && 'Your copies still work, and new ones use older data.'}
    </Notice>
  );
}
