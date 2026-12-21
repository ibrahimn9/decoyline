import type { ColumnState } from '@decoyline/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../api/client.ts';
import { useAfter, useNow } from '../lib/hooks.ts';
import { exact } from '../lib/time.ts';

/** Each kind of data has its own paint: scallops, waves, bars, dots and broken lines. */
const PAINTS = {
  name: [16, 16, 'M0 0a8 8 0 0 0 16 0M-8 8a8 8 0 0 0 16 0M8 8a8 8 0 0 0 16 0', 2],
  contact: [24, 10, 'M-6 5q3-3.5 6 0t12 0 12 0 6 0', 2],
  date: [10, 10, 'M2.5 0v10', 3],
  number: [12, 12, 'M3 3h.01M9 9h.01', 4],
  text: [20, 12, 'M2 3h9M15 3h3M2 9h3M9 9h9', 2.4],
} as const;
type Paint = keyof typeof PAINTS;

const PAINT_OF: Readonly<Record<string, Paint>> = {
  name: 'name',
  company: 'name',
  email: 'contact',
  phone: 'contact',
  address: 'contact',
  url: 'contact',
  ip: 'contact',
  date_of_birth: 'date',
  date: 'date',
  identifier: 'number',
  amount: 'number',
  card: 'number',
  iban: 'number',
};

function Texture({ paint }: { paint: Paint }) {
  const id = useId();
  const [width, height, lines, stroke] = PAINTS[paint];
  return (
    <>
      <defs>
        <pattern
          id={id}
          width={width}
          height={height}
          patternUnits="userSpaceOnUse"
          patternTransform="scale(.62)"
        >
          <path
            d={lines}
            fill="none"
            stroke="currentColor"
            strokeWidth={stroke}
            strokeLinecap={paint === 'number' || paint === 'text' ? 'round' : 'butt'}
          />
        </pattern>
      </defs>
      <rect width="24" height="18" fill={`url(#${id})`} />
    </>
  );
}

const STATES = {
  masked: ['masked', 'Masked'],
  kept: ['kept', 'Kept'],
  left_out: ['out', 'Left out'],
  needs_review: ['review', 'Needs review'],
} as const;

/** One of the four states: always its word and its texture, never colour alone. */
export function StateLabel({ state, kind = null }: { state: ColumnState; kind?: string | null }) {
  const [look, word] = STATES[state];
  return (
    <span className={`st ${look}`}>
      <svg viewBox="0 0 24 18" aria-hidden="true">
        {state === 'masked' && <Texture paint={PAINT_OF[kind ?? ''] ?? 'text'} />}
        {state === 'kept' && (
          <rect
            x="3"
            y="3"
            width="18"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
        )}
        {state === 'left_out' && <path d="M5 9h14" stroke="currentColor" strokeWidth="2.5" />}
        {state === 'needs_review' && (
          <rect
            x="2"
            y="2"
            width="20"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeDasharray="3 2.5"
          />
        )}
      </svg>
      {word}
    </span>
  );
}

/** A time in few words, with the exact one on hover and for screen readers. */
export function Time({ at, as }: { at: string; as: (at: string, now: number) => string }) {
  const now = useNow();
  return (
    <time dateTime={at} title={exact(at)}>
      {as(at, now)}
      <span className="vh"> ({exact(at)})</span>
    </time>
  );
}

export function Title({
  children,
  about,
  action,
  page,
}: {
  children: string;
  about?: ReactNode;
  action?: ReactNode;
  /** For the browser's tab, when the heading is a sentence. */
  page?: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // After a change of place the focus waited on the page for its heading (see `Content`).
  useEffect(() => {
    if (document.activeElement?.id === 'content') heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="hd">
      <title>{`${page ?? children} · Decoyline`}</title>
      <div>
        <h1 tabIndex={-1} ref={heading}>
          {children}
        </h1>
        {about !== undefined && <p>{about}</p>}
      </div>
      {action}
    </div>
  );
}

/**
 * `act`: this needs you. `fail`: it went wrong. `plain`: good to know. A failure is announced at
 * once, the others when the reader is free.
 */
export function Notice({
  tone = 'plain',
  title,
  children,
  action,
}: {
  tone?: 'act' | 'fail' | 'plain';
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={`note ${tone}`} role={tone === 'fail' ? 'alert' : 'status'}>
      <div>
        {title !== undefined && <strong>{title}</strong>}
        {children !== undefined && <div>{children}</div>}
      </div>
      {action}
    </div>
  );
}

/** What went wrong, in the API's own words, and what still works. */
export function Problem({
  error,
  retry,
  still,
}: {
  error: Error | null;
  retry?: () => void;
  still?: string;
}) {
  if (!error) return null;
  const refused = error instanceof ApiError ? error.problem : null;
  const internal = refused?.code === 'internal' || refused?.code === 'not_ready';
  return (
    <Notice
      tone="fail"
      title={refused ? refused.title : 'We couldn’t reach Decoyline'}
      action={
        retry && (
          <button type="button" className="alt" onClick={retry}>
            Try again
          </button>
        )
      }
    >
      {refused ? refused.detail : error.message} {still}
      {internal && (
        <span className="s">
          {' '}
          Request <code>{refused.request_id}</code>
        </span>
      )}
    </Notice>
  );
}

/** Waits for an answer: nothing at first, then "Loading…", or the problem with "Try again". */
export function Loaded<T>({
  query,
  page,
  children,
}: {
  query: UseQueryResult<T>;
  /** For a whole page: its heading until the real one is there. */
  page?: string;
  children: (data: T) => ReactNode;
}) {
  if (query.data !== undefined) {
    return (
      <>
        {query.isError && (
          <Problem
            error={query.error}
            retry={() => void query.refetch()}
            still="What you see is from before."
          />
        )}
        {children(query.data)}
      </>
    );
  }
  return (
    <>
      {page !== undefined && (
        <div className="hd">
          <title>{`${page} · Decoyline`}</title>
          <h1>{page}</h1>
        </div>
      )}
      {query.isError ? (
        <Problem error={query.error} retry={() => void query.refetch()} />
      ) : (
        <Loading />
      )}
    </>
  );
}

export function Loading() {
  const late = useAfter(500);
  return (
    <p className="wait s" role="status">
      {late ? 'Loading…' : ''}
    </p>
  );
}

/** Something to paste elsewhere, with a button that takes it. */
export function CopyBox({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState<'no' | 'yes' | 'selected'>('no');
  const box = useRef<HTMLPreElement>(null);
  /** Without HTTPS, as on many internal addresses, the browser has no clipboard for us. */
  const select = () => {
    if (box.current) getSelection()?.selectAllChildren(box.current);
    setDone('selected');
  };
  const copy = () => {
    if (!isSecureContext) {
      select();
      return;
    }
    navigator.clipboard.writeText(text).then(() => {
      setDone('yes');
    }, select);
  };
  return (
    <div className="copybox">
      <pre ref={box} tabIndex={0} aria-label={label}>
        <code>{text}</code>
      </pre>
      <button type="button" className="alt" onClick={copy}>
        Copy<span className="vh"> {label}</span>
      </button>
      <span className="s" role="status">
        {done === 'yes' && 'Copied'}
        {done === 'selected' && 'Selected: press Ctrl or ⌘ and C'}
      </span>
    </div>
  );
}

/** A label, its field, and what is wrong with it. `children` gets the names that join them. */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null | undefined;
  children: (names: {
    id: string;
    'aria-describedby': string | undefined;
    'aria-invalid': boolean;
  }) => ReactNode;
}) {
  const id = useId();
  const described = [hint !== undefined && `${id}-hint`, error && `${id}-error`].filter(Boolean);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        'aria-describedby': described.length > 0 ? described.join(' ') : undefined,
        'aria-invalid': Boolean(error),
      })}
      {hint !== undefined && (
        <p className="s" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="wrong" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

/** Asks once more, in the place of the button that was pressed. */
export function Confirm({
  label,
  ask,
  yes,
  run,
  busy = false,
}: {
  label: string;
  ask: ReactNode;
  yes: string;
  run: () => void;
  busy?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const no = useRef<HTMLButtonElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (asking) no.current?.focus();
    else if (moved.current) start.current?.focus();
    moved.current = asking;
  }, [asking]);
  if (!asking) {
    return (
      <button
        ref={start}
        type="button"
        className="small"
        disabled={busy}
        onClick={() => {
          setAsking(true);
        }}
      >
        {label}
      </button>
    );
  }
  return (
    <span className="ask" role="group" aria-label={label}>
      <span>{ask}</span>
      <button
        type="button"
        className="small"
        onClick={() => {
          setAsking(false);
          run();
        }}
      >
        {yes}
      </button>
      <button
        ref={no}
        type="button"
        className="small"
        onClick={() => {
          setAsking(false);
        }}
      >
        No
      </button>
    </span>
  );
}
