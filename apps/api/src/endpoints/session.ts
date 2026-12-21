import {
  acceptInvitationSchema,
  emptySchema,
  sessionSchema,
  signInSchema,
} from '@decoyline/contracts';
import type { Session } from '@decoyline/contracts';
import {
  acceptInvitation,
  endSession,
  findPersonToSignIn,
  inviteFirstAdmin,
  sourcesOf,
  startSession,
} from '@decoyline/db';
import type { Caller } from '@decoyline/db';
import argon2 from 'argon2';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Context, Deps } from '../http/endpoint.ts';
import { ProblemError } from '../http/problem.ts';
import { hashOf, newSecret } from '../http/secrets.ts';

const SESSION_HOURS = 12;
const FIRST_ADMIN_HOURS = 24;

/** Argon2id with the library's settings: 64 MB, 3 passes (NFR-SEC-02). */
const hashPassword = (password: string) => argon2.hash(password, { type: argon2.argon2id });

/** Compared against when nobody has this email, so that the time taken doesn't tell. */
let decoy: Promise<string> | undefined;

type Person = Extract<Caller, { kind: 'person' }>;

export function personOf(caller: Caller | null): Person {
  if (caller?.kind !== 'person') throw new Error('this endpoint is for people only');
  return caller;
}

async function describe(deps: Deps, caller: Person): Promise<Session> {
  return {
    person: {
      id: caller.personId,
      email: caller.email,
      name: caller.name,
      is_admin: caller.isAdmin,
    },
    sources: await sourcesOf(deps.pool, caller),
  };
}

async function open(context: Context<unknown, unknown, unknown>, personId: string): Promise<void> {
  const token = newSecret();
  await startSession(context.deps.pool, personId, hashOf(token), SESSION_HOURS);
  context.setCookie(token, SESSION_HOURS * 3600);
}

const signIn = endpoint({
  method: 'POST',
  path: '/v1/session',
  summary: 'Sign in',
  access: 'public',
  body: signInSchema,
  answer: emptySchema,
  handle: async (context) => {
    const { pool, limits } = context.deps;
    const account = context.body.email.toLowerCase();
    if (!limits.signInPerAccount.allows(account) || !limits.signInPerAddress.allows(context.ip)) {
      throw new ProblemError('too_many_requests', 'Too many tries. Wait 15 minutes.');
    }
    const person = await findPersonToSignIn(pool, account);
    decoy ??= hashPassword(newSecret());
    const hash = person?.passwordHash ?? (await decoy);
    const isRight = await argon2.verify(hash, context.body.password);
    if (!person?.passwordHash || person.disabled || !isRight) {
      limits.signInPerAccount.count(account);
      limits.signInPerAddress.count(context.ip);
      throw new ProblemError('not_signed_in', 'The email or the password is wrong.');
    }
    limits.signInPerAccount.forget(account);
    await open(context, person.id);
    return {};
  },
});

const whoAmI = endpoint({
  method: 'GET',
  path: '/v1/session',
  summary: 'Who am I, with roles per source',
  access: 'person',
  answer: sessionSchema,
  handle: (context) => describe(context.deps, personOf(context.caller)),
});

const signOut = endpoint({
  method: 'DELETE',
  path: '/v1/session',
  summary: 'Sign out',
  access: 'person',
  answer: z.undefined(),
  status: 204,
  handle: async (context) => {
    if (context.sessionToken !== null) {
      await endSession(context.deps.pool, hashOf(context.sessionToken));
    }
    context.setCookie('', 0);
    return undefined;
  },
});

const useInvitation = endpoint({
  method: 'POST',
  path: '/v1/invitations/:token',
  summary: 'Set a password with an invitation link',
  access: 'public',
  params: z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  body: acceptInvitationSchema,
  answer: emptySchema,
  handle: async (context) => {
    const { password, name, email } = context.body;
    const result = await acceptInvitation(context.deps.pool, hashOf(context.params.token), {
      passwordHash: await hashPassword(password),
      name,
      email,
    });
    if ('refused' in result) {
      switch (result.refused) {
        case 'not_found':
          throw new ProblemError('not_found', 'This link was used already, or has expired.');
        case 'email_required':
          throw new ProblemError('invalid_request', 'Give your email: you are the first admin.', [
            'email',
          ]);
        case 'name_in_use':
          throw new ProblemError('name_in_use', 'Somebody else signs in with this email.', [
            'email',
          ]);
      }
    }
    await open(context, result.personId);
    return {};
  },
});

export const sessionEndpoints = [signIn, whoAmI, signOut, useInvitation];

/**
 * When nobody can sign in as an admin, writes a link for the first one to the log, once
 * (FR-USR-01, ADR-026). The link is never stored: only its hash is.
 */
export async function welcomeFirstAdmin(deps: Deps): Promise<string | null> {
  const token = newSecret();
  if (!(await inviteFirstAdmin(deps.pool, hashOf(token), FIRST_ADMIN_HOURS))) return null;
  // `first`: the page asks for a name and an email too.
  const link = new URL(`/welcome?first=1#${token}`, deps.settings.PUBLIC_URL).href;
  deps.logger.warn(
    { link, hours: FIRST_ADMIN_HOURS },
    'nobody can sign in as an admin yet: open this link to become the first one',
  );
  return link;
}
