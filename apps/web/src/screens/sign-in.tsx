import { emptySchema } from '@decoyline/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode, SubmitEvent } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router';

import { call, hasCode } from '../api/client.ts';
import type { ApiError } from '../api/client.ts';
import { useAction, useSession } from '../api/queries.ts';
import { safeBack } from '../lib/back.ts';
import { Field, Notice, Problem, Title } from '../ui/parts.tsx';

function Alone({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="alone">
      <span className="mark" aria-hidden="true" />
      <Title>{title}</Title>
      {children}
    </main>
  );
}

const read = (event: SubmitEvent<HTMLFormElement>) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  return (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
};

export function SignInScreen() {
  const session = useSession();
  const [query] = useSearchParams();
  const client = useQueryClient();
  const signIn = useAction(['session'], async (body: { email: string; password: string }) => {
    await call('POST', '/v1/session', emptySchema, body);
    // Whoever was here before may have seen more.
    client.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== 'session' });
  });
  if (session.data) return <Navigate to={safeBack(query.get('back'))} replace />;
  const wrong = hasCode(signIn.error, 'not_signed_in') || hasCode(signIn.error, 'invalid_request');
  return (
    <Alone title="Sign in">
      {query.has('back') && !signIn.isError && (
        <Notice>Sign in to go on. You come back to the same page.</Notice>
      )}
      <form
        onSubmit={(event) => {
          const field = read(event);
          signIn.mutate({ email: field('email'), password: field('password') });
        }}
      >
        <Field label="Email">
          {(names) => (
            <input {...names} name="email" type="email" autoComplete="username" required />
          )}
        </Field>
        <Field label="Password">
          {(names) => (
            <input
              {...names}
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          )}
        </Field>
        {wrong ? (
          <Notice tone="fail">The email or the password is wrong.</Notice>
        ) : (
          <Problem error={signIn.error} />
        )}
        <button type="submit" className="go" disabled={signIn.isPending}>
          Sign in
        </button>
      </form>
    </Alone>
  );
}

const LEAST_PASSWORD = 12;

const isAbout = ({ problem }: ApiError, subject: string) => problem.subjects.includes(subject);

/** The link of an invitation. The secret is after the `#`, so it is in no log of a server. */
export function WelcomeScreen() {
  const [query] = useSearchParams();
  const [token] = useState(() => location.hash.slice(1));
  const [problem, setProblem] = useState<string | null>(null);
  const accept = useAction(['session'], (body: Record<string, string>) =>
    call('POST', `/v1/invitations/${encodeURIComponent(token)}`, emptySchema, body),
  );
  if (
    token === '' ||
    (hasCode(accept.error, 'invalid_request') && isAbout(accept.error, 'token'))
  ) {
    return (
      <Alone title="Welcome">
        <Notice>
          This link is incomplete. Copy all of it, also the part after the <code>#</code>.
        </Notice>
      </Alone>
    );
  }
  if (hasCode(accept.error, 'not_found')) {
    return (
      <Alone title="Welcome">
        <Notice tone="fail" title="This link doesn’t work any more">
          It was used already, or it is too old. Ask an admin for a new one.
        </Notice>
        <p>
          <Link to="/sign-in">Sign in</Link>
        </p>
      </Alone>
    );
  }
  // The first admin's invitation has no name and email yet, and the link says so.
  const first = query.has('first');
  return (
    <Alone title="Welcome">
      <p>
        {first
          ? 'You are the first admin. Say who you are, and choose a password.'
          : 'Choose a password for Decoyline.'}
      </p>
      <form
        onSubmit={(event) => {
          const field = read(event);
          const password = field('password');
          if (password.length < LEAST_PASSWORD) {
            setProblem(`Use ${LEAST_PASSWORD} characters or more.`);
            return;
          }
          if (password !== field('again')) {
            setProblem('The two passwords are different.');
            return;
          }
          setProblem(null);
          accept.mutate(
            { password, ...(first && { name: field('name'), email: field('email') }) },
            {
              // A new start: nothing of whoever was signed in here before is left.
              onSuccess: () => {
                location.replace('/');
              },
            },
          );
        }}
      >
        {first && (
          <>
            <Field label="Name">
              {(names) => <input {...names} name="name" autoComplete="name" required />}
            </Field>
            <Field label="Email">
              {(names) => (
                <input {...names} name="email" type="email" autoComplete="username" required />
              )}
            </Field>
          </>
        )}
        <Field label="New password" hint={`${LEAST_PASSWORD} characters or more.`} error={problem}>
          {(names) => (
            <input
              {...names}
              name="password"
              type="password"
              autoComplete="new-password"
              required
            />
          )}
        </Field>
        <Field label="The same password again">
          {(names) => (
            <input {...names} name="again" type="password" autoComplete="new-password" required />
          )}
        </Field>
        <Problem error={accept.error} />
        <button type="submit" className="go" disabled={accept.isPending}>
          Save the password
        </button>
      </form>
    </Alone>
  );
}
