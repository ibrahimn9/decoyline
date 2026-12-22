import type { Session } from '@decoyline/contracts';
import { Suspense, useEffect, useRef } from 'react';
import { Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router';

import { useFollowed, useSession } from './api/queries.ts';
import { recall, remember } from './lib/storage.ts';
import { ColumnsScreen } from './screens/columns.tsx';
import { CopiesScreen } from './screens/copies.tsx';
import { ProofScreen } from './screens/proof.tsx';
import { SignInScreen, WelcomeScreen } from './screens/sign-in.tsx';
import { SliceScreen } from './screens/slice.tsx';
import { Header } from './ui/header.tsx';
import { later } from './ui/later.tsx';
import { Loading, Notice, Problem, Title } from './ui/parts.tsx';
import { PlaceContext } from './ui/place.tsx';
import type { Place } from './ui/place.tsx';

// Most people never open these.
const ConnectScreen = later('/connect', () => import('./screens/connect.tsx'));
const DatabaseScreen = later('/database', () => import('./screens/database.tsx'));
const HistoryScreen = later('/history', () => import('./screens/history.tsx'));
const PeopleScreen = later('/people', () => import('./screens/people.tsx'));
const LimitsScreen = later('/limits', () => import('./screens/limits.tsx'));

export function App() {
  return (
    <Routes>
      <Route path="/sign-in" element={<SignInScreen />} />
      <Route path="/welcome" element={<WelcomeScreen />} />
      <Route path="*" element={<Inside />} />
    </Routes>
  );
}

/** Everything that needs a session. */
function Inside() {
  const session = useSession();
  const { pathname, search } = useLocation();
  if (session.data) return <Signed session={session.data} />;
  if (session.data === null) {
    const back = `${pathname}${search}`;
    const query = back === '/' ? '' : `?${new URLSearchParams({ back }).toString()}`;
    return <Navigate to={`/sign-in${query}`} replace />;
  }
  return (
    <main className="alone">
      {session.isError ? (
        <Problem error={session.error} retry={() => void session.refetch()} />
      ) : (
        <Loading />
      )}
    </main>
  );
}

/** The one in the address, or the last one used here, or the first (ADR-027). */
function usePlaceOf(session: Session): Place | null {
  const [query] = useSearchParams();
  const { sources, person } = session;
  const named = query.get('source');
  const source =
    sources.find(({ id }) => id === named) ??
    sources.find(({ id }) => id === recall('source')) ??
    sources[0];
  const id = source?.id;
  useEffect(() => {
    if (id !== undefined) remember('source', id);
  }, [id]);
  if (!source) return null;
  return {
    session,
    source,
    reviewer: person.is_admin || source.role !== 'developer',
    admin: person.is_admin,
  };
}

function Signed({ session }: { session: Session }) {
  const place = usePlaceOf(session);
  const admin = session.person.is_admin;
  return (
    <>
      <Header session={session} place={place} />
      <Content>
        <Suspense fallback={<Loading />}>
          <Routes>
            {admin && <Route path="/connect" element={<ConnectScreen />} />}
            {admin && <Route path="/people" element={<PeopleScreen session={session} />} />}
            {admin && <Route path="/limits" element={<LimitsScreen />} />}
            {place && (
              // A new key: nothing typed for one database is left over for another.
              <Route path="*" element={<OfSource key={place.source.id} place={place} />} />
            )}
            {!place && admin && <Route path="*" element={<Navigate to="/connect" replace />} />}
            <Route path="*" element={<NothingYet />} />
          </Routes>
        </Suspense>
      </Content>
    </>
  );
}

function OfSource({ place }: { place: Place }) {
  useFollowed(place.source.id);
  return (
    <PlaceContext value={place}>
      <Routes>
        <Route path="/" element={<CopiesScreen />} />
        <Route path="/columns" element={<ColumnsScreen />} />
        <Route path="/proof" element={<ProofScreen />} />
        <Route path="/proof/:refresh" element={<ProofScreen />} />
        {place.reviewer && <Route path="/slice" element={<SliceScreen />} />}
        {place.reviewer && <Route path="/history" element={<HistoryScreen />} />}
        {place.admin && <Route path="/database" element={<DatabaseScreen />} />}
        <Route path="*" element={<NoSuchPage />} />
      </Routes>
    </PlaceContext>
  );
}

/** A new place starts at its heading, so a screen reader says where it is. */
function Content({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  const box = useRef<HTMLElement>(null);
  const last = useRef(pathname);
  useEffect(() => {
    if (last.current === pathname) return;
    last.current = pathname;
    scrollTo(0, 0);
    // The heading of a page that still loads has no `tabindex`: the real one takes the focus later.
    const heading = box.current?.querySelector<HTMLElement>('h1[tabindex]');
    (heading ?? box.current)?.focus({ preventScroll: true });
  }, [pathname]);
  return (
    <main id="content" className="scr" ref={box} tabIndex={-1}>
      {children}
    </main>
  );
}

function NothingYet() {
  return (
    <>
      <Title>No database yet</Title>
      <Notice>You can’t see any database yet. Ask an admin of Decoyline for a role on one.</Notice>
    </>
  );
}

function NoSuchPage() {
  return (
    <>
      <Title>There is nothing here</Title>
      <Notice>This page doesn’t exist, or your role doesn’t include it.</Notice>
    </>
  );
}
