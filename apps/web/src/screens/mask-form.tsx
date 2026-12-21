import type { Column } from '@decoyline/contracts';
import { useState } from 'react';

import { kindName } from '../lib/words.ts';
import { Field } from '../ui/parts.tsx';

type Options = Record<string, unknown>;
type Choice = readonly [value: string, name: string];

/** Options of a kind that have a few answers. The first one is what applies when nobody says. */
const PARTS: Readonly<Record<string, { option: string; label: string; choices: Choice[] }>> = {
  name: {
    option: 'part',
    label: 'Which part of a name',
    choices: [
      ['full', 'First and last name'],
      ['first', 'First name'],
      ['last', 'Last name'],
    ],
  },
  address: {
    option: 'part',
    label: 'Which part of an address',
    choices: [
      ['full', 'All of it'],
      ['street', 'Street and number'],
      ['postcode', 'Postcode'],
      ['city', 'Town'],
    ],
  },
  phone: {
    option: 'format',
    label: 'Written as',
    choices: [
      ['', 'Like the original'],
      ['FR', 'French'],
      ['US', 'American'],
      ['undialable', 'A number nobody can call'],
    ],
  },
};
/** With these, names, places and moved dates of one person agree with each other. */
const BASED = new Set(['name', 'email', 'address', 'date']);
/** The fakes that can be inside JSON. */
const IN_JSON = [
  'name',
  'email',
  'phone',
  'address',
  'company',
  'date_of_birth',
  'amount',
  'card',
  'iban',
  'ip',
  'url',
  'identifier',
  'free_text',
];

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');
const without = (options: Options, name: string): Options =>
  Object.fromEntries(Object.entries(options).filter(([one]) => one !== name));
const isRecord = (value: unknown): value is Options => typeof value === 'object' && value !== null;

/** Chooses the kind of fake and its options, and shows what copies would hold (FR-COL-07). */
export function MaskForm({
  column,
  others,
  busy,
  onMask,
}: {
  column: Column;
  others: Column[];
  busy: boolean;
  onMask: (mask: { kind: string; options: Options }) => void;
}) {
  const start = column.mask ?? column.proposed_mask;
  const [kind, setKind] = useState(start?.kind ?? column.masks[0] ?? '');
  const [options, setOptions] = useState<Options>(start?.options ?? {});
  const set = (name: string, value: unknown) => {
    const rest = without(options, name);
    setOptions(value === '' || value === undefined ? rest : { ...rest, [name]: value });
  };
  const part = PARTS[kind];
  const example = column.examples[kind];
  return (
    <form
      className="ask-form"
      onSubmit={(event) => {
        event.preventDefault();
        onMask({ kind, options });
      }}
    >
      <div className="row">
        <Field label="Replace it with">
          {(names) => (
            <select
              {...names}
              value={kind}
              onChange={(event) => {
                setKind(event.target.value);
                setOptions({});
              }}
            >
              {column.masks.map((one) => (
                <option key={one} value={one}>
                  {kindName(one)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {part && (
          <Field label={part.label}>
            {(names) => (
              <select
                {...names}
                value={textOf(options[part.option]) || part.choices[0]?.[0]}
                onChange={(event) => {
                  set(part.option, event.target.value);
                }}
              >
                {part.choices.map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {(kind === 'card' || kind === 'iban') && (
          <Field label="Check digits">
            {(names) => (
              <select
                {...names}
                value={options.valid === true ? 'yes' : ''}
                onChange={(event) => {
                  set('valid', event.target.value === 'yes' ? true : undefined);
                }}
              >
                <option value="">Wrong, so nobody can use it</option>
                <option value="yes">Right, for code that checks them</option>
              </select>
            )}
          </Field>
        )}
        {BASED.has(kind) && others.length > 1 && (
          <Field label="About the person in">
            {(names) => (
              <select
                {...names}
                value={textOf(options.basedOn)}
                onChange={(event) => {
                  set('basedOn', event.target.value);
                }}
              >
                <option value="">{kind === 'date' ? 'This row' : 'This value'}</option>
                {others
                  .filter(({ id }) => id !== column.id)
                  .map(({ id, name }) => (
                    <option key={id} value={name}>
                      {name}
                    </option>
                  ))}
              </select>
            )}
          </Field>
        )}
      </div>
      {kind === 'json' && (
        <Paths
          column={column}
          paths={isRecord(options.paths) ? options.paths : {}}
          onChange={(paths) => {
            set('paths', paths);
          }}
        />
      )}
      {example !== undefined && (
        <p className="s">
          It looks like <span className="m">{example}</span>. Made from an invented word, not from
          this column.
        </p>
      )}
      <div className="acts">
        <button type="submit" className="small" disabled={busy || kind === ''}>
          Mask it like this
        </button>
      </div>
    </form>
  );
}

/** Each known field of a JSON column. What isn't chosen here is taken out (ADR-021). */
function Paths({
  column,
  paths,
  onChange,
}: {
  column: Column;
  paths: Options;
  onChange: (paths: Options) => void;
}) {
  const found = column.json_paths;
  if (!found || found.length === 0) {
    return (
      <p className="s">
        We found no field that many rows share, so every field is taken out of copies.
      </p>
    );
  }
  const valueOf = (path: string): string => {
    const rule = paths[path];
    if (!isRecord(rule)) return 'remove';
    return rule.do === 'mask' ? textOf(rule.kind) : textOf(rule.do);
  };
  return (
    <fieldset className="paths">
      <legend>Fields. Any other field is taken out.</legend>
      {found.map(({ path, kind }) => (
        <Field
          key={path}
          label={path}
          {...(kind !== null && { hint: `Looks like: ${kindName(kind).toLowerCase()}` })}
        >
          {(names) => (
            <select
              {...names}
              value={valueOf(path)}
              onChange={({ target: { value } }) => {
                const rest = without(paths, path);
                if (value === 'remove') onChange(rest);
                else if (value === 'keep') onChange({ ...rest, [path]: { do: 'keep' } });
                else onChange({ ...rest, [path]: { do: 'mask', kind: value } });
              }}
            >
              <option value="remove">Take it out</option>
              <option value="keep">Keep the real value</option>
              <optgroup label="Mask it with">
                {IN_JSON.map((one) => (
                  <option key={one} value={one}>
                    {kindName(one)}
                  </option>
                ))}
              </optgroup>
            </select>
          )}
        </Field>
      ))}
    </fieldset>
  );
}
