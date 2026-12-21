import { useHistory } from '../api/queries.ts';
import { line } from '../lib/history.ts';
import { ago } from '../lib/time.ts';
import { Loading, Problem, Time, Title } from '../ui/parts.tsx';
import { usePlace } from '../ui/place.tsx';

/** Who changed which rule, and when? (FR-HIS-01, blueprint S7) */
export default function HistoryScreen() {
  const { source } = usePlace();
  const history = useHistory(source.id);
  const entries = history.data?.pages.flatMap(({ items }) => items) ?? [];
  return (
    <>
      <Title page="History" about="Nothing here can be changed or deleted, by anybody.">
        {`History of ${source.name}`}
      </Title>
      {history.isPending && <Loading />}
      <Problem error={history.error} retry={() => void history.refetch()} />
      <ol className="past long">
        {entries.map((entry) => {
          const { who, before, subject, after } = line(entry);
          return (
            <li key={entry.id}>
              <span>
                <strong>{who}</strong> {before} <span className="m">{subject}</span> {after}
              </span>
              <span className="s">
                <Time at={entry.at} as={ago} />
              </span>
            </li>
          );
        })}
      </ol>
      {history.hasNextPage && (
        <button
          type="button"
          className="alt"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          Show older ones
        </button>
      )}
    </>
  );
}
