import type { Column } from '@decoyline/contracts';
import { useId, useState } from 'react';

import type { Decide } from './columns.tsx';
import { groups, isWaiting, together } from '../lib/columns.ts';
import type { Group, Together } from '../lib/columns.ts';
import { kindName, many } from '../lib/words.ts';

const VERB: Readonly<Record<Together, string>> = {
  mask: 'Mask',
  keep: 'Keep',
  leave_out: 'Leave out',
};
const DONE: Readonly<Record<Together, string>> = {
  mask: 'masked',
  keep: 'kept',
  leave_out: 'left out',
};

/**
 * One line for each kind of suggestion in the whole database (FR-COL-04). Nothing is ticked for
 * plain columns: keeping is never the easy way.
 */
export function TogetherList({ columns, decide }: { columns: Column[]; decide: Decide }) {
  const found = groups(columns);
  const json = columns.filter((column) => isWaiting(column) && column.suggestion?.kind === 'json');
  if (found.length === 0 && json.length === 0) return null;
  return (
    <section className="together" aria-label="Decide together">
      {found.length > 0 && <h2>Decide together</h2>}
      <div className="kinds">
        {found.map((group) => (
          // A new key after each decision, so no tick is left on a column that is gone.
          <GroupLine
            key={`${group.action} ${group.kind ?? ''} ${group.columns.length}`}
            group={group}
            decide={decide}
          />
        ))}
      </div>
      {json.length > 0 && (
        <p className="s">
          JSON, {many(json.length, 'column')}: decided one by one, because each field has its own
          rule.
        </p>
      )}
    </section>
  );
}

function GroupLine({ group, decide }: { group: Group; decide: Decide }) {
  const { kind, action, columns } = group;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(
    () => new Set(action === 'mask' ? columns.map((column) => column.id) : []),
  );
  const chosen = columns.filter((column) => ticked.has(column.id));
  const toggle = (columnId: string) => {
    const next = new Set(ticked);
    if (!next.delete(columnId)) next.add(columnId);
    setTicked(next);
  };
  const all = chosen.length === columns.length;
  const button = `${VERB[action]} ${many(chosen.length, 'column')}`;
  return (
    <div className="kind">
      <button
        type="button"
        className="fold"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <strong>{kind === null ? 'Not recognised' : kindName(kind)}</strong>,{' '}
        {many(columns.length, 'column')}
        {action === 'leave_out' && ' without a fake that fits'}
      </button>
      <div id={id} hidden={!open}>
        <label className="tick">
          <input
            type="checkbox"
            checked={all}
            onChange={() => {
              setTicked(new Set(all ? [] : columns.map((column) => column.id)));
            }}
          />
          All of them
        </label>
        <ul>
          {columns.map((column) => (
            <li key={column.id}>
              <label className="tick">
                <input
                  type="checkbox"
                  checked={ticked.has(column.id)}
                  onChange={() => {
                    toggle(column.id);
                  }}
                />
                <span>
                  <span className="m">
                    {column.table}.{column.name}
                  </span>
                  {column.suggestion?.reason && (
                    <span className="sub">{column.suggestion.reason}</span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="alt"
          disabled={chosen.length === 0 || decide.busy}
          onClick={() => {
            decide.run(
              chosen.flatMap((column) => together(action, column) ?? []),
              `${many(chosen.length, 'column')} ${chosen.length === 1 ? 'is' : 'are'} ${DONE[action]} now.`,
            );
          }}
        >
          {button}
        </button>
      </div>
    </div>
  );
}
