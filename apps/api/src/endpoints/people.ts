import {
  changePersonSchema,
  emptySchema,
  idSchema,
  invitationSchema,
  invitePersonSchema,
  pageQuerySchema,
  pageSchema,
  personSchema,
  roleChangeSchema,
} from '@decoyline/contracts';
import type { Person } from '@decoyline/contracts';
import {
  changePerson,
  findPerson,
  inviteAgain,
  invitePerson,
  listPeople,
  setRole,
} from '@decoyline/db';
import type { PeopleRefusal, PersonListed } from '@decoyline/db';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { notFound, ProblemError } from '../http/problem.ts';
import { hashOf, newSecret } from '../http/secrets.ts';
import { personOf } from './session.ts';

const INVITATION_HOURS = 7 * 24;

export const toPerson = (person: PersonListed): Person => ({
  id: person.id,
  email: person.email,
  name: person.name,
  is_admin: person.isAdmin,
  disabled: person.disabled,
  joined: person.joined,
  created_at: person.createdAt.toISOString(),
  roles: person.roles.map(({ sourceId, role }) => ({ source_id: sourceId, role })),
});

function refuse(refusal: PeopleRefusal | null): void {
  switch (refusal) {
    case null:
      return;
    case 'not_found':
      throw notFound();
    case 'name_in_use':
      throw new ProblemError('name_in_use', 'Somebody else signs in with this email.', ['email']);
    case 'self':
      throw new ProblemError(
        'invalid_request',
        'You can’t disable yourself or take away your own admin right. Ask another admin.',
      );
  }
}

const linkFor = (deps: Deps, token: string) =>
  new URL(`/invitation#${token}`, deps.settings.PUBLIC_URL).href;

async function invitationOf(deps: Deps, personId: string, token: string) {
  const person = await findPerson(deps.pool, personId);
  if (!person) throw notFound();
  return {
    person: toPerson(person),
    link: linkFor(deps, token),
    expires_at: new Date(Date.now() + INVITATION_HOURS * 3_600_000).toISOString(),
  };
}

const personParams = z.strictObject({ id: idSchema });

export const peopleEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/people',
    summary: 'List people',
    access: 'admin',
    query: pageQuerySchema,
    answer: pageSchema(personSchema),
    handle: async ({ deps, query }) => {
      const page = await listPeople(deps.pool, query);
      return { items: page.items.map(toPerson), next: page.next };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/people',
    summary: 'Invite a person; the link is in this answer, once',
    access: 'admin',
    body: invitePersonSchema,
    answer: invitationSchema,
    status: 201,
    handle: async ({ deps, body, caller }) => {
      const token = newSecret();
      const result = await invitePerson(
        deps.pool,
        personOf(caller).personId,
        { email: body.email, name: body.name, isAdmin: body.is_admin },
        hashOf(token),
        INVITATION_HOURS,
      );
      if ('refused' in result) refuse(result.refused);
      return invitationOf(deps, 'personId' in result ? result.personId : '', token);
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/people/:id/invitation',
    summary: 'A new link, when the first expired or to set another password',
    access: 'admin',
    params: personParams,
    answer: invitationSchema,
    status: 201,
    handle: async ({ deps, params, caller }) => {
      const token = newSecret();
      refuse(
        await inviteAgain(
          deps.pool,
          personOf(caller).personId,
          params.id,
          hashOf(token),
          INVITATION_HOURS,
        ),
      );
      return invitationOf(deps, params.id, token);
    },
  }),
  endpoint({
    method: 'PATCH',
    path: '/v1/people/:id',
    summary: 'Name, admin, disabled',
    access: 'admin',
    params: personParams,
    body: changePersonSchema,
    answer: personSchema,
    handle: async ({ deps, params, body, caller }) => {
      refuse(
        await changePerson(deps.pool, personOf(caller).personId, params.id, {
          name: body.name,
          isAdmin: body.is_admin,
          disabled: body.disabled,
        }),
      );
      const person = await findPerson(deps.pool, params.id);
      if (!person) throw notFound();
      return toPerson(person);
    },
  }),
  endpoint({
    method: 'PUT',
    path: '/v1/sources/:id/roles/:personId',
    summary: 'Give or remove a role',
    access: 'admin',
    scope: 'source',
    params: z.strictObject({ id: idSchema, personId: idSchema }),
    body: roleChangeSchema,
    answer: emptySchema,
    handle: async ({ deps, params, body, caller, sourceId }) => {
      refuse(
        await setRole(
          deps.pool,
          personOf(caller).personId,
          sourceId ?? '',
          params.personId,
          body.role,
        ),
      );
      return {};
    },
  }),
];
