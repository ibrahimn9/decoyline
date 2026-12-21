import type { Copy } from '@decoyline/contracts';

import { useNow } from '../lib/hooks.ts';
import { depth, places } from '../lib/pond.ts';
import { age } from '../lib/time.ts';
import { usePlace } from '../ui/place.tsx';

const DAY = 86_400_000;
/** Past eight copies, only yours and the shared ones are on the water. */
const MOST = 8;
const ON_PHONE = 4;

/** One duck per copy. It repeats the table below, so screen readers skip it. */
export function Pond({ copies }: { copies: Copy[] }) {
  const { session } = usePlace();
  const now = useNow();
  const me = session.person.id;
  const afloat = copies
    .filter(({ state }) => state === 'requested' || state === 'ready')
    .filter(({ owner_id, shared }) => copies.length <= MOST || shared || owner_id === me)
    .map((copy) => {
      const from = Date.parse(copy.data_as_of ?? copy.created_at);
      const life = Date.parse(copy.expires_at) - from;
      return { copy, age: (now - from) / DAY, used: life > 0 ? (now - from) / life : 1 };
    })
    .sort((a, b) => a.age - b.age || (a.copy.id < b.copy.id ? 1 : -1))
    .slice(0, MOST);
  const days = 7;
  const wide = places(afloat, days, 12);
  const narrow = places(afloat.slice(0, ON_PHONE), days, 26);
  const owners = afloat.map(({ copy }) => copy.owner_id ?? copy.token_id);
  return (
    <div className="pond" aria-hidden="true">
      <div className="w" />
      {afloat.map((duck, i) => {
        const { copy } = duck;
        const several = owners.filter((one) => one === owners[i]).length > 1;
        const name = several ? copy.name : copy.owner_id === me ? 'You' : copy.owner_name;
        const style = {
          '--x': `${wide[i] ?? 0}%`,
          '--xs': `${narrow[i] ?? 0}%`,
          '--s': `${copy.state === 'requested' ? 4 : depth(duck)}%`,
        } as React.CSSProperties;
        const far = i >= ON_PHONE ? ' far' : '';
        return (
          <div key={copy.id} style={style} className={`float${far}`}>
            <div className={copy.state === 'requested' ? 'dk plain' : 'dk'} />
            <div className="lb">
              <b>{name}</b>
              {copy.state === 'requested'
                ? 'Preparing'
                : age(copy.data_as_of ?? copy.created_at, now)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
