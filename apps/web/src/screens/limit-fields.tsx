import { LIMITS } from '@decoyline/contracts';
import type { LimitName } from '@decoyline/contracts';

import { number } from '../lib/words.ts';
import { Field } from '../ui/parts.tsx';

const WORDS: Readonly<Record<LimitName, string>> = {
  connections: 'Connections to production at once',
  minutes: 'Minutes a refresh may read production',
  keys: 'Rows a slice may hold in memory',
  fingerprints: 'Values the leak check may search for',
  copies: 'Copies a person or token may have',
  days: 'Days a copy lives when nobody says',
  most_days: 'Days a copy may live at most',
};
const ORDER = Object.keys(WORDS) as LimitName[];

/** Each limit with the value that applies when it is empty, and the most allowed. */
export function LimitFields({
  now,
  otherwise,
}: {
  now: { [K in LimitName]?: number | undefined };
  otherwise: (name: LimitName) => { value: number; from: string };
}) {
  return (
    <div className="limits">
      {ORDER.map((name) => {
        const { value, from } = otherwise(name);
        return (
          <Field
            key={name}
            label={WORDS[name]}
            hint={`Empty: ${number(value)}, ${from}. At most ${number(LIMITS[name].most)}.`}
          >
            {(names) => (
              <input
                {...names}
                name={name}
                type="number"
                min={1}
                max={LIMITS[name].most}
                placeholder={String(value)}
                defaultValue={now[name]}
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}

/** Empty means: the default again. */
export function readLimits(form: FormData): Record<LimitName, number | null> {
  return Object.fromEntries(
    ORDER.map((name) => {
      const value = form.get(name);
      return [name, typeof value === 'string' && value !== '' ? Number(value) : null];
    }),
  ) as Record<LimitName, number | null>;
}
