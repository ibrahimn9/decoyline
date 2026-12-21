import type { Refresh, Source } from '@decoyline/contracts';
import type { ReactNode } from 'react';

import { FailedRefresh, Progress, RefreshNow } from './copies.tsx';
import { isRunning, useSlice } from '../api/queries.ts';
import { many, number } from '../lib/words.ts';
import { Notice, Problem } from '../ui/parts.tsx';
import { Go, usePlace } from '../ui/place.tsx';

interface Step {
  name: string;
  done: boolean;
  says: ReactNode;
  /** The orange button when this step is next, and a quiet one when it is only possible. */
  action: (main: boolean) => ReactNode;
}

const link = (path: string, words: string) =>
  function Action(main: boolean) {
    return (
      <Go path={path} className={main ? 'go' : 'alt'}>
        {words}
      </Go>
    );
  };

/** Before the first refresh: what is done, and what comes next (blueprint S1). */
export function FirstSteps({ source, refreshes }: { source: Source; refreshes: Refresh[] }) {
  const { reviewer, admin } = usePlace();
  const slice = useSlice(source.id, reviewer);
  const [latest] = refreshes;
  const running = latest && isRunning(latest) ? latest : undefined;
  if (!reviewer) {
    return (
      <Notice title="There is no data to copy yet">
        Somebody still has to decide about its columns and start the first refresh. The people who
        can do that are its reviewers and the admins of Decoyline.
      </Notice>
    );
  }
  const read = source.server_version !== null;
  const steps: Step[] = [
    {
      name: 'Connect',
      done: read,
      says: read
        ? `Version ${String(source.server_version)}. This account can only read.`
        : source.state === 'failed'
          ? 'We couldn’t read the structure.'
          : 'Reading the structure…',
      action: (main) => admin && link('/database', 'See the connection')(main),
    },
    {
      name: 'Decide about the columns',
      done: read && source.waiting === 0,
      says:
        source.waiting === 0
          ? 'Every column has a decision.'
          : `${many(source.waiting, 'column')} ${source.waiting === 1 ? 'needs' : 'need'} a decision. Until then ${source.waiting === 1 ? 'it is' : 'they are'} empty in every copy.`,
      action: link('/columns', source.waiting === 0 ? 'Look at them' : 'Decide'),
    },
    {
      name: 'Choose a slice',
      done: Boolean(slice.data),
      says: slice.data
        ? `${number(slice.data.share)}% of ${slice.data.root}, and everything that belongs to it.`
        : 'Choose how much data to take, such as 2% of the customers.',
      action: link('/slice', slice.data ? 'Change it' : 'Choose'),
    },
    {
      name: 'Refresh',
      done: false,
      says: 'Copies the slice, masks it and looks for original values. Then everybody can get a copy.',
      action: (main) => slice.data && read && <RefreshNow main={main} />,
    },
  ];
  const next = steps.findIndex(({ done }) => !done);
  return (
    <>
      <Problem error={slice.error} retry={() => void slice.refetch()} />
      {latest?.state === 'failed' && <FailedRefresh refresh={latest} works={false} />}
      {running && <Progress refresh={running} />}
      <ol className="steps">
        {steps.map(({ name, done, says, action }, i) => (
          <li key={name} aria-current={i === next ? 'step' : undefined}>
            <div>
              <h2>{name}</h2>
              <p>
                {done && <span className="vh">Done. </span>}
                {says}
              </p>
            </div>
            {!running && action(i === next)}
          </li>
        ))}
      </ol>
    </>
  );
}
