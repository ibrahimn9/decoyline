import type { Session } from '@decoyline/contracts';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

import icon from '../../assets/logo/decoyline-icon.svg';
import { send } from '../api/client.ts';
import { useSource } from '../api/queries.ts';
import { many } from '../lib/words.ts';
import { recall, remember } from '../lib/storage.ts';
import type { Place } from './place.tsx';
import { to } from './place.tsx';

const PLACES = [
  { path: '/', name: 'Copies', reviewer: false },
  { path: '/columns', name: 'Columns', reviewer: false },
  { path: '/slice', name: 'Slice', reviewer: true },
  { path: '/proof', name: 'Proof', reviewer: false },
] as const;

export const isAt = (pathname: string, path: string) =>
  path === '/' ? pathname === '/' : pathname === path || pathname.startsWith(`${path}/`);

/** The logo, the database, four places on the waterline, and the rest under the person's name. */
export function Header({ session, place }: { session: Session; place: Place | null }) {
  const { pathname } = useLocation();
  return (
    <header>
      <a className="skip" href="#content">
        Skip to the content
      </a>
      <div className="bar">
        <div className="lg">
          <Link to={place ? to('/', place.source.id) : '/'} className="home">
            <img src={icon} alt="" />
            decoyline
          </Link>
          {place && <Databases session={session} place={place} />}
        </div>
        {place && (
          <nav aria-label="Places">
            {PLACES.filter(({ reviewer }) => !reviewer || place.reviewer).map(({ path, name }) => (
              <Link
                key={path}
                to={to(path, place.source.id)}
                aria-current={isAt(pathname, path) ? 'page' : undefined}
              >
                {name}
                {path === '/columns' && place.reviewer && <Waiting sourceId={place.source.id} />}
                <i aria-hidden="true" />
              </Link>
            ))}
          </nav>
        )}
        <PersonMenu session={session} place={place} />
      </div>
      <div className="wl" />
    </header>
  );
}

function Waiting({ sourceId }: { sourceId: string }) {
  const { data } = useSource(sourceId);
  if (!data?.waiting) return null;
  return (
    <b>
      {data.waiting}
      <span className="vh"> {many(data.waiting, 'column').replace(/^\S+ /, '')} to decide</span>
    </b>
  );
}

/** Plain text with one database, and a choice with several. */
function Databases({ session, place }: { session: Session; place: Place }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  if (session.sources.length < 2) return <span className="db m">{place.source.name}</span>;
  return (
    <select
      className="db m"
      aria-label="Database"
      value={place.source.id}
      onChange={(event) => {
        // One refresh belongs to one database, so another one starts at the list.
        const path = pathname.startsWith('/proof/') ? '/proof' : pathname;
        void navigate(to(path, event.target.value));
      }}
    >
      {session.sources.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  );
}

function PersonMenu({ session, place }: { session: Session; place: Place | null }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const admin = session.person.is_admin;
  const signOut = useMutation({
    mutationFn: () => send('DELETE', '/v1/session'),
    // Loads the page again, so nothing this person saw stays in memory.
    onSettled: () => {
      location.assign('/sign-in');
    },
  });

  useEffect(() => {
    if (!open) return undefined;
    const away = (event: Event) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const item = (path: string, name: string): ReactNode => (
    <li>
      <Link
        to={place ? to(path, place.source.id) : path}
        onClick={() => {
          setOpen(false);
        }}
      >
        {name}
      </Link>
    </li>
  );
  return (
    <div className="who" ref={box}>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {session.person.name}
        <svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true">
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </button>
      <div id={id} className="menu" hidden={!open}>
        <ul>
          {place?.admin && item('/database', 'Database settings')}
          {place?.reviewer && item('/history', 'History')}
          {admin && item('/people', 'People')}
          {admin && item('/limits', 'Default limits')}
          {admin && item('/connect', 'Connect a database')}
        </ul>
        <Theme />
        <button
          type="button"
          onClick={() => {
            signOut.mutate();
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

const THEMES = [
  ['', 'As the system'],
  ['light', 'Light'],
  ['dark', 'Dark'],
] as const;

function Theme() {
  const [theme, setTheme] = useState(() => recall('theme') ?? '');
  return (
    <label>
      Theme
      <select
        value={theme}
        onChange={(event) => {
          const { value } = event.target;
          setTheme(value);
          remember('theme', value === '' ? null : value);
          if (value === '') delete document.documentElement.dataset.theme;
          else document.documentElement.dataset.theme = value;
        }}
      >
        {THEMES.map(([value, name]) => (
          <option key={name} value={value}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
