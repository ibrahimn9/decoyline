import { settingsSchema } from '@decoyline/contracts';
import type { LimitName, Settings } from '@decoyline/contracts';

import { LimitFields, readLimits } from './limit-fields.tsx';
import { call } from '../api/client.ts';
import { useAction, useDefaultLimits } from '../api/queries.ts';
import { Loaded, Problem, Title } from '../ui/parts.tsx';

/** For every database that sets none of its own (ADR-026, blueprint S8). */
export default function LimitsScreen() {
  const settings = useDefaultLimits();
  return (
    <>
      <Title about="For every database that has no value of its own. A change applies from the next refresh or copy.">
        Default limits
      </Title>
      <Loaded query={settings}>{(now) => <LimitsForm settings={now} />}</Loaded>
    </>
  );
}

function LimitsForm({ settings: { limits } }: { settings: Settings }) {
  const save = useAction(['settings'], (values: Record<LimitName, number | null>) =>
    call('PATCH', '/v1/settings', settingsSchema, { limits: values }),
  );
  const chosen = Object.fromEntries(
    Object.entries(limits).flatMap(([name, limit]) => (limit.chosen ? [[name, limit.value]] : [])),
  );
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(readLimits(new FormData(event.currentTarget)));
      }}
    >
      <LimitFields
        now={chosen}
        otherwise={(name) => ({ value: limits[name].built_in, from: 'the built-in value' })}
      />
      <Problem error={save.error} />
      <div className="acts">
        <button type="submit" className="alt" disabled={save.isPending}>
          Save the limits
        </button>
        <span role="status">{save.isSuccess && 'Saved'}</span>
      </div>
    </form>
  );
}
