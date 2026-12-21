import {
  CronError,
  emptySchema,
  LIMITS,
  newTokenSchema,
  nextRun,
  parseCron,
  sourceSchema,
} from '@decoyline/contracts';
import type { Source } from '@decoyline/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { z } from 'zod';

import { AddressForm, ReaderAccount } from './address-form.tsx';
import type { Address } from './address-form.tsx';
import { LimitFields, readLimits } from './limit-fields.tsx';
import { call, send } from '../api/client.ts';
import {
  useDefaultLimits,
  useProblems,
  useSource,
  useSourceAction,
  useTokens,
} from '../api/queries.ts';
import { useNow } from '../lib/hooks.ts';
import { readSchedule, WEEKDAYS, writeSchedule } from '../lib/schedule.ts';
import { ago, day } from '../lib/time.ts';
import { many } from '../lib/words.ts';
import { Confirm, CopyBox, Field, Loaded, Notice, Problem, Time, Title } from '../ui/parts.tsx';
import { Go, usePlace } from '../ui/place.tsx';

/** How is it set up? (FR-UI-02, blueprint S6) */
export default function DatabaseScreen() {
  const { source: here } = usePlace();
  /** When it was last read, at the moment somebody asked for another reading. */
  const [asked, setAsked] = useState<string | null | undefined>(undefined);
  const source = useSource(here.id, asked !== undefined);
  return (
    <Loaded query={source} page="Database settings">
      {(about) => {
        const reading =
          about.state === 'new' || (asked !== undefined && asked === about.checked_at);
        return (
          <>
            <Title page="Database settings">{`Settings of ${about.name}`}</Title>
            <Reading
              source={about}
              reading={reading}
              onAsk={() => {
                setAsked(about.checked_at);
              }}
            />
            <Connection
              key={JSON.stringify(about.address)}
              source={about}
              onSaved={() => {
                setAsked(about.checked_at);
              }}
            />
            <NotCopied />
            <Schedule key={about.schedule} schedule={about.schedule} />
            <Limits source={about} />
            <Tokens />
            <MaskKey />
            <Remove name={about.name} />
          </>
        );
      }}
    </Loaded>
  );
}

function Part({
  title,
  about,
  children,
}: {
  title: string;
  about?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="part">
      <div>
        <h2>{title}</h2>
        {about !== undefined && <p className="s">{about}</p>}
      </div>
      <div>{children}</div>
    </section>
  );
}

const useChange = () => {
  const { source } = usePlace();
  return useSourceAction(source.id, (body: Record<string, unknown>) =>
    call('PATCH', `/v1/sources/${source.id}`, sourceSchema, body),
  );
};

/** What the last reading says: the version, or what is wrong and the SQL that fixes it. */
function Reading({
  source,
  reading,
  onAsk,
}: {
  source: Source;
  reading: boolean;
  onAsk: () => void;
}) {
  const again = useSourceAction(source.id, () =>
    call('POST', `/v1/sources/${source.id}/read`, emptySchema),
  );
  if (reading) {
    return (
      <Notice title="Reading the structure…">
        It looks at the tables, and at a sample of each column to suggest what it holds. No value is
        kept.
      </Notice>
    );
  }
  const button = (
    <button
      type="button"
      className="alt"
      disabled={again.isPending}
      onClick={() => {
        onAsk();
        again.mutate(undefined);
      }}
    >
      Read it again
    </button>
  );
  const failed = source.read_error;
  return (
    <>
      {failed ? (
        <Notice tone="fail" title="We couldn’t read this database" action={button}>
          {failed.message}
          {source.server_version !== null && ' What we read before still counts.'}
          {failed.problems.length > 0 && (
            <ul className="fixes">
              {failed.problems.map(({ problem, fix }) => (
                <li key={problem}>
                  {problem}
                  {fix !== null && <CopyBox text={fix} label={`the SQL that fixes: ${problem}`} />}
                </li>
              ))}
            </ul>
          )}
        </Notice>
      ) : (
        <Notice
          title={`Version ${String(source.server_version)}. This account can only read.`}
          action={button}
        >
          Read {source.checked_at && <Time at={source.checked_at} as={ago} />}, and again before
          every refresh.{' '}
          {source.waiting > 0 && (
            <Go path="/columns">{many(source.waiting, 'column')} to decide</Go>
          )}
        </Notice>
      )}
      <Problem error={again.error} />
    </>
  );
}

function Connection({ source, onSaved }: { source: Source; onSaved: () => void }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(source.state === 'failed');
  const change = useChange();
  const { address } = source;
  if (!address) return null;
  return (
    <Part title="Connection" about="The password is sealed for the worker. We never show it again.">
      <p className="m">
        {address.username}@{address.host}:{address.port}/{address.database}
      </p>
      <details
        open={open}
        onToggle={(event) => {
          setOpen(event.currentTarget.open);
        }}
      >
        <summary>Change the connection</summary>
        <AddressForm
          now={{ name: source.name, address }}
          hasAuthority={address.has_tls_authority}
          onSave={(body: Address) => {
            change.mutate(
              { ...body },
              {
                onSuccess: () => {
                  onSaved();
                  // Its name is in the header too.
                  void client.invalidateQueries({ queryKey: ['session'] });
                },
              },
            );
          }}
        >
          <Problem error={change.error} still="The connection is as it was." />
          <button type="submit" className="alt" disabled={change.isPending}>
            Save and read it again
          </button>
        </AddressForm>
        <ReaderAccount />
      </details>
    </Part>
  );
}

function NotCopied() {
  const { source } = usePlace();
  const problems = useProblems(source.id);
  return (
    <Part title="What can’t be copied" about="These are left out of every copy.">
      <Loaded query={problems}>
        {({ not_copied: objects, tables, columns }) => {
          const lines = [
            ...tables.map((one) => ({ name: one.table, what: 'table', why: one.problem })),
            ...columns.map((one) => ({
              name: `${one.table}.${one.column}`,
              what: 'column',
              why: one.problem,
            })),
            ...objects.map(({ name, kind, reason }) => ({
              name,
              what: kind.toLowerCase(),
              why: reason,
            })),
          ];
          if (lines.length === 0) return <p>Nothing. Everything we read can be in a copy.</p>;
          return (
            <details open={lines.length <= 5}>
              <summary>{many(lines.length, 'thing')}</summary>
              <ul className="items">
                {lines.map(({ name, what, why }) => (
                  <li key={`${what} ${name}`}>
                    <div>
                      <span className="m">{name}</span> <span className="s">{what}</span>
                      <span className="sub">{why}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          );
        }}
      </Loaded>
    </Part>
  );
}

/** The next time of a cron line, or what is wrong with it. */
function preview(cron: string | null, now: number): { next?: string; wrong?: string } {
  if (cron === null) return {};
  try {
    const next = nextRun(parseCron(cron), new Date(now));
    return next ? { next: next.toISOString() } : { wrong: 'This never comes.' };
  } catch (error) {
    if (error instanceof CronError) return { wrong: error.message };
    throw error;
  }
}

function Schedule({ schedule }: { schedule: string | null }) {
  const [plan, setPlan] = useState(() => readSchedule(schedule));
  const now = useNow();
  const change = useChange();
  const cron = writeSchedule(plan);
  const { next, wrong } = preview(cron, now);
  return (
    <Part title="Schedule" about="When refreshes start by themselves. Times are in UTC.">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (wrong === undefined) change.mutate({ schedule: cron });
        }}
      >
        <div className="row">
          <Field label="Refresh">
            {(names) => (
              <select
                {...names}
                value={plan.kind}
                onChange={(event) => {
                  const kind = event.target.value as typeof plan.kind;
                  setPlan({
                    ...plan,
                    kind,
                    cron: kind === 'cron' ? (cron ?? plan.cron) : plan.cron,
                  });
                }}
              >
                <option value="never">Only by hand</option>
                <option value="daily">Every day</option>
                <option value="weekly">Every week</option>
                <option value="cron">As a cron line</option>
              </select>
            )}
          </Field>
          {plan.kind === 'weekly' && (
            <Field label="On">
              {(names) => (
                <select
                  {...names}
                  value={plan.weekday}
                  onChange={(event) => {
                    setPlan({ ...plan, weekday: Number(event.target.value) });
                  }}
                >
                  {WEEKDAYS.map((name, i) => (
                    <option key={name} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          {(plan.kind === 'daily' || plan.kind === 'weekly') && (
            <Field label="At, in UTC">
              {(names) => (
                <input
                  {...names}
                  type="time"
                  required
                  value={plan.time}
                  onChange={(event) => {
                    setPlan({ ...plan, time: event.target.value });
                  }}
                />
              )}
            </Field>
          )}
          {plan.kind === 'cron' && (
            <Field
              label="Cron line"
              hint="Minute, hour, day of the month, month, day of the week."
              error={wrong}
            >
              {(names) => (
                <input
                  {...names}
                  className="m"
                  required
                  value={plan.cron}
                  onChange={(event) => {
                    setPlan({ ...plan, cron: event.target.value });
                  }}
                />
              )}
            </Field>
          )}
        </div>
        {next !== undefined && (
          <p className="s">
            {cron === schedule ? 'Next' : 'It would be next'} <Time at={next} as={day} />, in your
            time.
          </p>
        )}
        <Problem error={change.error} />
        <div className="acts">
          <button type="submit" className="alt" disabled={change.isPending || cron === schedule}>
            Save the schedule
          </button>
          <span role="status">{change.isSuccess && 'Saved'}</span>
        </div>
      </form>
    </Part>
  );
}

const LANGUAGES = [
  ['en', 'English'],
  ['fr', 'French'],
  ['ar', 'Arabic'],
] as const;

function Limits({ source }: { source: Source }) {
  const defaults = useDefaultLimits();
  const change = useChange();
  const now = source.settings ?? {};
  return (
    <Part
      title="Fakes and limits"
      about="For this database only. Changes apply from the next refresh or copy."
    >
      <Loaded query={defaults}>
        {({ limits }) => (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const country = form.get('country');
              change.mutate({
                settings: {
                  ...readLimits(form),
                  language: form.get('language'),
                  country:
                    typeof country === 'string' && country !== '' ? country.toUpperCase() : null,
                },
              });
            }}
          >
            <div className="row">
              <Field label="Language of invented names and texts">
                {(names) => (
                  <select {...names} name="language" defaultValue={now.language ?? 'en'}>
                    {LANGUAGES.map(([value, words]) => (
                      <option key={value} value={value}>
                        {words}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field
                label="Country of phone numbers"
                hint="Two letters, such as FR. Empty: fake numbers can’t be called."
              >
                {(names) => (
                  <input
                    {...names}
                    name="country"
                    maxLength={2}
                    pattern="[A-Za-z]{2}"
                    defaultValue={now.country}
                  />
                )}
              </Field>
            </div>
            <LimitFields
              now={now}
              otherwise={(name) => ({
                value: limits[name].value,
                from:
                  limits[name].value === LIMITS[name].usual
                    ? 'the usual value'
                    : 'the default here',
              })}
            />
            <Problem error={change.error} />
            <div className="acts">
              <button type="submit" className="alt" disabled={change.isPending}>
                Save
              </button>
              <span role="status">{change.isSuccess && 'Saved'}</span>
            </div>
          </form>
        )}
      </Loaded>
    </Part>
  );
}

function Tokens() {
  const { source } = usePlace();
  const tokens = useTokens(source.id);
  const [made, setMade] = useState<z.output<typeof newTokenSchema> | null>(null);
  const create = useSourceAction(source.id, (body: Record<string, unknown>) =>
    call('POST', `/v1/sources/${source.id}/tokens`, newTokenSchema, body),
  );
  const revoke = useSourceAction(source.id, (id: string) => send('DELETE', `/v1/tokens/${id}`));
  return (
    <Part title="Tokens for CI" about="A token acts for a program, on this database only.">
      <p>
        The API calls this database <code>{source.id}</code>.
      </p>
      <Loaded query={tokens}>
        {(list) =>
          list.length === 0 ? (
            <p>No tokens yet.</p>
          ) : (
            <ul className="items">
              {list.map((token) => (
                <li key={token.id}>
                  <div>
                    <strong>{token.name}</strong> <code>{token.prefix}…</code>
                    <span className="sub">
                      {token.role === 'reviewer' ? 'Reviewer' : 'Developer'},{' '}
                      {token.revoked ? (
                        'revoked'
                      ) : (
                        <>
                          ends <Time at={token.expires_at} as={day} />
                        </>
                      )}
                    </span>
                  </div>
                  {!token.revoked && (
                    <Confirm
                      label="Revoke"
                      ask="Programs that use it stop working."
                      yes="Revoke it"
                      busy={revoke.isPending}
                      run={() => {
                        revoke.mutate(token.id);
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      {made && (
        <Notice title={`Copy the token of ${made.name} now`}>
          We can’t show it again.
          <CopyBox text={made.token} label="the new token" />
        </Notice>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const element = event.currentTarget;
          const form = new FormData(element);
          create.mutate(
            {
              name: form.get('name'),
              role: form.get('role'),
              expires_in_days: Number(form.get('days')),
            },
            {
              onSuccess: (token) => {
                setMade(token);
                element.reset();
              },
            },
          );
        }}
      >
        <div className="row">
          <Field label="Name of the new token">
            {(names) => <input {...names} name="name" required maxLength={100} />}
          </Field>
          <Field label="It may">
            {(names) => (
              <select {...names} name="role" defaultValue="developer">
                <option value="developer">Get copies</option>
                <option value="reviewer">Get copies and start refreshes</option>
              </select>
            )}
          </Field>
          <Field label="Days it lives">
            {(names) => (
              <input
                {...names}
                name="days"
                type="number"
                min={1}
                max={365}
                required
                defaultValue={90}
              />
            )}
          </Field>
        </div>
        <Problem error={create.error ?? revoke.error} />
        <button type="submit" className="alt" disabled={create.isPending}>
          Create a token
        </button>
      </form>
    </Part>
  );
}

function MaskKey() {
  const { source } = usePlace();
  const change = useSourceAction(source.id, () =>
    call('POST', `/v1/sources/${source.id}/mask-key`, emptySchema),
  );
  return (
    <Part title="Masking key" about="The same value gives the same fake as long as this key stays.">
      <p>
        Change it if somebody may have seen it. Every fake is a different one from the next refresh.
        Copies that exist now stay as they are.
      </p>
      <Confirm
        label="Change the masking key"
        ask="Every fake changes from the next refresh."
        yes="Change it"
        busy={change.isPending}
        run={() => {
          change.mutate(undefined);
        }}
      />
      {change.isSuccess && <p role="status">The worker makes a new key.</p>}
      <Problem error={change.error} />
    </Part>
  );
}

function Remove({ name }: { name: string }) {
  const { source } = usePlace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [typed, setTyped] = useState('');
  const remove = useSourceAction(source.id, () =>
    call('DELETE', `/v1/sources/${source.id}`, emptySchema, { name: typed }),
  );
  return (
    <Part title="Remove this database" about="Production itself isn’t touched.">
      <p>
        Its copies, its masked data, its decisions and its password are deleted. Its history stays.
      </p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          remove.mutate(undefined, {
            onSuccess: () => {
              client.removeQueries({ queryKey: ['source', source.id] });
              void client.invalidateQueries({ queryKey: ['session'] });
              void navigate('/');
            },
          });
        }}
      >
        <Field label={`Type ${name} to remove it`}>
          {(names) => (
            <input
              {...names}
              autoComplete="off"
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
              }}
            />
          )}
        </Field>
        <Problem error={remove.error} />
        <button type="submit" className="alt" disabled={typed !== name || remove.isPending}>
          Remove it and its copies
        </button>
      </form>
    </Part>
  );
}
