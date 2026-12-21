import type { Column, ColumnChange } from '@decoyline/contracts';
import { useEffect, useId, useRef, useState } from 'react';

import type { Decide } from './columns.tsx';
import { MaskForm } from './mask-form.tsx';
import { useColumnHistory } from '../api/queries.ts';
import {
  again,
  canBeDecided,
  isWaiting,
  keep,
  leaveOut,
  mask,
  needsReason,
  shown,
} from '../lib/columns.ts';
import { ago } from '../lib/time.ts';
import { kindName } from '../lib/words.ts';
import { Field, Loaded, StateLabel, Time } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

type Asking = 'keep' | 'mask' | null;

/** One column: what copies show, its state, and for a reviewer the three choices. */
export function ColumnRow({
  column,
  others,
  decide,
  startOpen,
}: {
  column: Column;
  others: Column[];
  decide: Decide;
  startOpen: boolean;
}) {
  const { reviewer } = usePlace();
  const [open, setOpen] = useState(startOpen);
  const [asking, setAsking] = useState<Asking>(null);
  const id = useId();
  const details = useRef<HTMLButtonElement>(null);
  const waiting = isWaiting(column);
  const { state, text, isExample } = shown(column);

  // The buttons somebody just used go away with the decision, so the keyboard stays in the row.
  const waited = useRef(waiting);
  useEffect(() => {
    if (waited.current && !waiting && document.activeElement === document.body) {
      details.current?.focus();
    }
    waited.current = waiting;
  }, [waiting]);

  const done = () => {
    setAsking(null);
  };
  const choices = {
    column,
    busy: decide.busy,
    onMask: () => {
      const proposed = column.proposed_mask;
      if (proposed === null || proposed.kind === 'json') setAsking('mask');
      else decide.run([mask(column, proposed)], `${column.name} is masked now.`, done);
    },
    onKeep: () => {
      if (needsReason(column)) setAsking('keep');
      else decide.run([keep(column)], `${column.name} is kept now.`, done);
    },
    onLeaveOut: () => {
      decide.run([leaveOut(column)], `${column.name} is left out now.`, done);
    },
  };

  return (
    <tbody className={open ? 'open' : undefined}>
      <tr>
        <td data-l="Column">
          <div>
            <span className="m">{column.name}</span>
            <span className="sub">{column.type}</span>
          </div>
        </td>
        <td data-l="Copies show">
          <div>
            {waiting && reviewer ? (
              <Choices {...choices} />
            ) : (
              <span className={isExample ? 'm' : 's'}>{text}</span>
            )}
            {waiting && reviewer && column.suggestion?.reason && (
              <span className="sub">{column.suggestion.reason}</span>
            )}
            {column.problem !== null && <span className="sub">{column.problem}</span>}
          </div>
        </td>
        <td data-l="State">
          <StateLabel state={state} kind={column.mask?.kind ?? null} />
        </td>
        <td className="more">
          {reviewer && canBeDecided(column) && (
            <button
              ref={details}
              type="button"
              className="small"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => {
                setOpen(!open);
                setAsking(null);
              }}
            >
              {open ? 'Close' : waiting ? 'More' : 'Change'}
              <span className="vh"> {column.name}</span>
            </button>
          )}
        </td>
      </tr>
      <tr id={id} className="inside" hidden={!open && asking === null}>
        <td colSpan={4}>
          {asking === 'keep' && (
            <KeepForm
              column={column}
              busy={decide.busy}
              onCancel={done}
              onKeep={(reason, names) => {
                decide.run([keep(column, reason, names)], `${column.name} is kept now.`, done);
              }}
            />
          )}
          {(asking === 'mask' || (open && asking === null)) && (
            <>
              {open && !waiting && <Choices {...choices} />}
              <MaskForm
                column={column}
                others={others}
                busy={decide.busy}
                onMask={(chosen) => {
                  decide.run([mask(column, chosen)], `${column.name} is masked now.`, done);
                }}
              />
            </>
          )}
          {open && <History column={column} decide={decide} />}
        </td>
      </tr>
    </tbody>
  );
}

/** All look equal, so the interface doesn't push an answer. */
function Choices({
  column,
  busy,
  onMask,
  onKeep,
  onLeaveOut,
}: {
  column: Column;
  busy: boolean;
  onMask: () => void;
  onKeep: () => void;
  onLeaveOut: () => void;
}) {
  return (
    <span className="pk" role="group" aria-label={`Decide about ${column.name}`}>
      <button type="button" disabled={busy} onClick={onMask}>
        Mask it
      </button>
      <button type="button" disabled={busy} onClick={onKeep}>
        Keep it
      </button>
      <button type="button" disabled={busy} onClick={onLeaveOut}>
        Leave it out
      </button>
    </span>
  );
}

function KeepForm({
  column,
  busy,
  onKeep,
  onCancel,
}: {
  column: Column;
  busy: boolean;
  onKeep: (reason: string, names: string) => void;
  onCancel: () => void;
}) {
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  return (
    <form
      className="ask-form"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => {
          const value = form.get(name);
          return typeof value === 'string' ? value.trim() : '';
        };
        onKeep(text('reason'), text('names'));
      }}
    >
      <Field
        label={`Why can the real values of ${column.name} be in every copy?`}
        hint={column.suggestion?.reason ?? 'We couldn’t tell what this column holds.'}
      >
        {(names) => (
          <input
            {...names}
            ref={first}
            name="reason"
            required
            maxLength={2000}
            pattern=".*\S.*"
            defaultValue={column.reason ?? ''}
          />
        )}
      </Field>
      <Field
        label="If words in it are also names of people, why is that fine?"
        hint="Leave this empty, and the leak check stops at such words. Product names and towns are common reasons."
      >
        {(names) => (
          <input
            {...names}
            name="names"
            maxLength={2000}
            defaultValue={column.name_hits_reason ?? ''}
          />
        )}
      </Field>
      <div className="acts">
        <button type="submit" className="small" disabled={busy}>
          Keep the real values
        </button>
        <button type="button" className="small" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const STATES = {
  needs_review: 'Needs review',
  masked: 'Masked',
  kept: 'Kept',
  left_out: 'Left out',
} as const;

const inWords = ({ state, mask_kind: kind }: ColumnChange['to']) =>
  state === 'masked' && kind !== null ? `Masked, ${kindName(kind).toLowerCase()}` : STATES[state];

/** Who decided what, when and why, with a way back (FR-COL-06). */
function History({ column, decide }: { column: Column; decide: Decide }) {
  const { source } = usePlace();
  const history = useColumnHistory(source.id, column.id);
  return (
    <div className="past">
      <h2>Decisions</h2>
      <Loaded query={history}>
        {(changes) =>
          changes.length === 0 ? (
            <p className="s">Nobody has decided about this column yet.</p>
          ) : (
            <ol>
              {changes.map((change, i) => (
                <li key={change.id}>
                  <span>
                    <strong>{inWords(change.to)}</strong> by {change.by?.name ?? 'Decoyline'},{' '}
                    <Time at={change.at} as={ago} />
                    {change.to.reason !== null && <>. “{change.to.reason}”</>}
                    {change.by === null && '. Its type changed, so the decision ended.'}
                  </span>
                  {i > 0 && change.to.state !== 'needs_review' && (
                    <button
                      type="button"
                      className="small"
                      disabled={decide.busy}
                      onClick={() => {
                        const { name } = column;
                        decide.run([again(column, change.to)], `${name} has its earlier decision.`);
                      }}
                    >
                      Put this back
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )
        }
      </Loaded>
    </div>
  );
}
