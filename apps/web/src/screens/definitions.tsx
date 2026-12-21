import type { SourceObject } from '@decoyline/contracts';
import { useId, useState } from 'react';

import { send } from '../api/client.ts';
import { useSourceAction } from '../api/queries.ts';
import { ago } from '../lib/time.ts';
import { Field, Problem, StateLabel, Time } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

/** Functions, views, defaults and checks whose text looks personal (FR-COL-09). */
export function Definitions({ objects }: { objects: SourceObject[] }) {
  return (
    <>
      <p className="lead">
        The text of these looks like it holds personal data. Until somebody decides, they are left
        out of copies, with everything that needs them.
      </p>
      <table className="stack">
        <caption className="vh">Definitions</caption>
        <thead>
          <tr>
            <th scope="col">Definition</th>
            <th scope="col">Why we ask</th>
            <th scope="col">State</th>
          </tr>
        </thead>
        <tbody>
          {objects.map((object) => (
            <DefinitionRow key={object.id} object={object} />
          ))}
        </tbody>
      </table>
    </>
  );
}

function DefinitionRow({ object }: { object: SourceObject }) {
  const { source } = usePlace();
  const [asking, setAsking] = useState<'keep' | 'leave_out' | null>(null);
  const [changing, setChanging] = useState(false);
  const label = useId();
  const decide = useSourceAction(source.id, (reason: string) =>
    send('PUT', `/v1/objects/${object.id}/rule`, {
      fingerprint: object.fingerprint,
      keep: asking === 'keep',
      reason,
    }),
  );
  const { rule } = object;
  const decided = rule?.current === true;
  const state = !decided ? 'needs_review' : rule.keep ? 'kept' : 'left_out';
  return (
    <tr>
      <td data-l="Definition">
        <div>
          <span className="m" id={label}>
            {object.identity}
          </span>
          <span className="sub">{object.kind.toLowerCase()}</span>
        </div>
      </td>
      <td data-l="Why we ask">
        <div>
          {object.reason}
          {rule && (
            <span className="sub">
              {decided ? 'Decided' : 'It changed since it was decided'}{' '}
              <Time at={rule.decided_at} as={ago} />: “{rule.reason}”
            </span>
          )}
          {!decided || changing ? (
            <span className="pk" role="group" aria-labelledby={label}>
              <button
                type="button"
                aria-pressed={asking === 'keep'}
                onClick={() => {
                  setAsking('keep');
                }}
              >
                Keep it
              </button>
              <button
                type="button"
                aria-pressed={asking === 'leave_out'}
                onClick={() => {
                  setAsking('leave_out');
                }}
              >
                Leave it out
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="small"
              onClick={() => {
                setChanging(true);
              }}
            >
              Change<span className="vh"> {object.identity}</span>
            </button>
          )}
          {asking !== null && (
            <form
              className="ask-form"
              onSubmit={(event) => {
                event.preventDefault();
                const reason = new FormData(event.currentTarget).get('reason');
                if (typeof reason !== 'string') return;
                decide.mutate(reason, {
                  onSuccess: () => {
                    setAsking(null);
                    setChanging(false);
                  },
                });
              }}
            >
              <Field
                label={
                  asking === 'keep' ? 'Why is its text fine in every copy?' : 'Why leave it out?'
                }
              >
                {(names) => (
                  <input {...names} name="reason" required maxLength={2000} pattern=".*\S.*" />
                )}
              </Field>
              <div className="acts">
                <button type="submit" className="small" disabled={decide.isPending}>
                  {asking === 'keep' ? 'Keep it as it is' : 'Leave it out'}
                </button>
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    setAsking(null);
                    setChanging(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          <Problem error={decide.error} />
        </div>
      </td>
      <td data-l="State">
        <StateLabel state={state} />
      </td>
    </tr>
  );
}
