import { copySchema } from '@decoyline/contracts';
import type { Copy } from '@decoyline/contracts';
import { useId, useState } from 'react';

import { call, send } from '../api/client.ts';
import { useSourceAction } from '../api/queries.ts';
import { useNow } from '../lib/hooks.ts';
import { age, day, inTime } from '../lib/time.ts';
import { bytes, number } from '../lib/words.ts';
import { Confirm, CopyBox, Field, Notice, Problem, Time } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

const DAY = 86_400_000;

const STATES: Readonly<Record<Copy['state'], string>> = {
  requested: 'Preparing',
  ready: 'Passed',
  closed: 'Closed',
  failed: 'Not made',
  expired: 'Expired',
  deleted: 'Deleted',
};

/** What to paste in a terminal. The password is in it only when the API has just given it. */
export function connectionCommand({ connection }: Copy, password: string | undefined): string {
  const { host, port, database, user } = connection;
  const name = password === undefined ? user : `${user}:${password}`;
  return `psql "postgresql://${name}@${host}:${port}/${database}"`;
}

/** A copy, and everything its owner can do with it (FR-CPY, blueprint S1). */
export function CopyRow({
  copy,
  password,
  onPassword,
  newerData,
}: {
  copy: Copy;
  password: string | undefined;
  onPassword: (copy: Copy) => void;
  /** A later refresh passed, so starting over gives fresher data. */
  newerData: boolean;
}) {
  const { session } = usePlace();
  const now = useNow();
  // A new copy opens by itself: its password is shown once.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? password !== undefined;
  const id = useId();
  const mine = copy.owner_id === session.person.id;
  const left = Date.parse(copy.expires_at) - now;
  const soon = mine && copy.state === 'ready' && left < DAY;
  return (
    <tbody className={open ? 'open' : undefined}>
      <tr>
        <td data-l="Copy" className="m">
          {copy.name}
        </td>
        <td data-l="For">
          {mine ? 'You' : copy.owner_name}
          {copy.shared && <span className="s"> · shared</span>}
        </td>
        <td data-l="Age">
          {copy.data_as_of === null ? '' : <Time at={copy.data_as_of} as={age} />}
        </td>
        <td data-l="Rows" className="n">
          {copy.rows === null ? '' : number(copy.rows)}
        </td>
        <td data-l="Leak check">
          {copy.reset_requested ? 'Starting over' : STATES[copy.state]}
          {soon && <span className="due">Ends {inTime(copy.expires_at, now)}</span>}
        </td>
        <td className="more">
          <button
            type="button"
            className="small"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => {
              setChosen(!open);
            }}
          >
            {open ? 'Close' : 'Open'}
            <span className="vh"> {copy.name}</span>
          </button>
        </td>
      </tr>
      <tr id={id} className="inside" hidden={!open}>
        <td colSpan={6}>
          {open && (
            <Details
              copy={copy}
              mine={mine}
              soon={soon}
              password={password}
              onPassword={onPassword}
              newerData={newerData}
            />
          )}
        </td>
      </tr>
    </tbody>
  );
}

function Details({
  copy,
  mine,
  soon,
  password,
  onPassword,
  newerData,
}: {
  copy: Copy;
  mine: boolean;
  soon: boolean;
  password: string | undefined;
  onPassword: (copy: Copy) => void;
  newerData: boolean;
}) {
  const works = copy.state === 'requested' || copy.state === 'ready';
  return (
    <>
      {copy.state === 'requested' && (
        <Notice>Preparing your copy. Nobody can connect before it is done.</Notice>
      )}
      {copy.why !== null && <Notice tone="fail">{copy.why}</Notice>}
      {works && (
        <>
          <CopyBox text={connectionCommand(copy, password)} label="the connection command" />
          {password === undefined ? (
            mine &&
            copy.state === 'ready' && (
              <p className="s">Forgot the password? Make a new one: the old one stops working.</p>
            )
          ) : (
            <p>
              <strong>Keep this password now. We can’t show it again.</strong>
            </p>
          )}
        </>
      )}
      <p className="s">
        Ends <Time at={copy.expires_at} as={day} />
        {copy.size_bytes !== null && `, ${bytes(copy.size_bytes)}`}. Treat it as private: the check
        can’t see everything.
      </p>
      <Actions copy={copy} mine={mine} soon={soon} onPassword={onPassword} newerData={newerData} />
    </>
  );
}

const WEEK = 7 * DAY;

function Actions({
  copy,
  mine,
  soon,
  onPassword,
  newerData,
}: {
  copy: Copy;
  mine: boolean;
  soon: boolean;
  onPassword: (copy: Copy) => void;
  newerData: boolean;
}) {
  const { source, admin } = usePlace();
  const [renaming, setRenaming] = useState(false);
  const url = `/v1/copies/${copy.id}`;
  const change = useSourceAction(source.id, (body: Record<string, unknown>) =>
    call('PATCH', url, copySchema, body),
  );
  const ask = useSourceAction(source.id, (what: 'password' | 'reset') =>
    call('POST', `${url}/${what}`, copySchema),
  );
  const remove = useSourceAction(source.id, () => send('DELETE', url));
  const busy = change.isPending || ask.isPending || remove.isPending;
  const ready = copy.state === 'ready' && !copy.reset_requested;
  const deletion = (
    <Confirm
      label="Delete"
      ask="Delete it and everything in it?"
      yes="Delete it"
      busy={busy}
      run={() => {
        remove.mutate(undefined);
      }}
    />
  );
  if (!mine) return admin ? <div className="acts">{deletion}</div> : null;
  return (
    <>
      <div className="acts">
        {ready && (
          <>
            <button
              type="button"
              className={soon ? 'small due' : 'small'}
              disabled={busy}
              onClick={() => {
                const until = Math.max(Date.now(), Date.parse(copy.expires_at)) + WEEK;
                change.mutate({ expires_at: new Date(until).toISOString() });
              }}
            >
              Keep 7 more days
            </button>
            <button
              type="button"
              className="small"
              disabled={busy}
              onClick={() => {
                ask.mutate('password', { onSuccess: onPassword });
              }}
            >
              New password
            </button>
            <button
              type="button"
              className="small"
              disabled={busy}
              onClick={() => {
                change.mutate({ shared: !copy.shared });
              }}
            >
              {copy.shared ? 'Stop sharing' : 'Share with everyone here'}
            </button>
            <button
              type="button"
              className="small"
              aria-expanded={renaming}
              onClick={() => {
                setRenaming(!renaming);
              }}
            >
              Rename
            </button>
            <Confirm
              label={newerData ? 'Start over with newer data' : 'Start over'}
              ask="Everything you changed in it is lost. The password stays."
              yes="Start over"
              busy={busy}
              run={() => {
                ask.mutate('reset');
              }}
            />
          </>
        )}
        {copy.state !== 'expired' && deletion}
      </div>
      {renaming && ready && (
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const name = new FormData(event.currentTarget).get('name');
            change.mutate(
              { name },
              {
                onSuccess: () => {
                  setRenaming(false);
                },
              },
            );
          }}
        >
          <Field label="New name">
            {(names) => (
              <input {...names} name="name" defaultValue={copy.name} required maxLength={63} />
            )}
          </Field>
          <button type="submit" className="small" disabled={busy}>
            Save the name
          </button>
        </form>
      )}
      <Problem error={change.error ?? ask.error ?? remove.error} still="The copy is as it was." />
    </>
  );
}
