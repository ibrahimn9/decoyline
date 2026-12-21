import { emptySchema, invitationSchema, personSchema } from '@decoyline/contracts';
import type { Person, Session } from '@decoyline/contracts';
import { useState } from 'react';
import type { z } from 'zod';

import { call } from '../api/client.ts';
import { useAction, usePeople } from '../api/queries.ts';
import { day } from '../lib/time.ts';
import { Confirm, CopyBox, Field, Loaded, Notice, Problem, Time, Title } from '../ui/parts.tsx';

type Invitation = z.output<typeof invitationSchema>;

/** Who can do what? (FR-USR, blueprint S8) */
export default function PeopleScreen({ session }: { session: Session }) {
  const people = usePeople();
  const [inviting, setInviting] = useState(false);
  const [made, setMade] = useState<Invitation | null>(null);
  const show = (invitation: Invitation) => {
    setMade(invitation);
    setInviting(false);
  };
  return (
    <>
      <Title
        about="A developer gets copies. A reviewer also decides about columns, the slice and refreshes. An admin can do everything, on every database."
        action={
          !inviting && (
            <button
              type="button"
              className="alt"
              onClick={() => {
                setInviting(true);
              }}
            >
              Invite a person
            </button>
          )
        }
      >
        People
      </Title>
      {inviting && (
        <Invite
          onMade={show}
          onCancel={() => {
            setInviting(false);
          }}
        />
      )}
      {made && (
        <Notice title={`Send this link to ${made.person.name}`}>
          It works once, until <Time at={made.expires_at} as={day} />. We can’t show it again.
          <CopyBox text={made.link} label="the invitation link" />
        </Notice>
      )}
      <Loaded query={people}>
        {(list) => (
          <table className="stack">
            <caption className="vh">People</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Role</th>
                <th scope="col">State</th>
                <th scope="col">
                  <span className="vh">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((person) => (
                <PersonRow key={person.id} person={person} session={session} onInvited={show} />
              ))}
            </tbody>
          </table>
        )}
      </Loaded>
    </>
  );
}

function Invite({
  onMade,
  onCancel,
}: {
  onMade: (invitation: Invitation) => void;
  onCancel: () => void;
}) {
  const invite = useAction(['people'], (body: Record<string, unknown>) =>
    call('POST', '/v1/people', invitationSchema, body),
  );
  return (
    <form
      className="ask-form"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        invite.mutate(
          {
            name: form.get('name'),
            email: form.get('email'),
            is_admin: form.get('admin') === 'on',
          },
          { onSuccess: onMade },
        );
      }}
    >
      <div className="row">
        <Field label="Name">
          {(names) => <input {...names} name="name" required maxLength={100} autoComplete="off" />}
        </Field>
        <Field label="Email" hint="They sign in with it. We send no emails.">
          {(names) => (
            <input
              {...names}
              name="email"
              type="email"
              required
              maxLength={254}
              autoComplete="off"
            />
          )}
        </Field>
      </div>
      <label className="tick">
        <input type="checkbox" name="admin" />
        An admin, who can do everything
      </label>
      <Problem error={invite.error} />
      <div className="acts">
        <button type="submit" className="small" disabled={invite.isPending}>
          Make the link
        </button>
        <button type="button" className="small" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const ROLES = [
  ['', 'No access'],
  ['developer', 'Developer'],
  ['reviewer', 'Reviewer'],
] as const;

function PersonRow({
  person,
  session,
  onInvited,
}: {
  person: Person;
  session: Session;
  onInvited: (invitation: Invitation) => void;
}) {
  const isMe = person.id === session.person.id;
  const change = useAction(['people'], (body: Record<string, unknown>) =>
    call('PATCH', `/v1/people/${person.id}`, personSchema, body),
  );
  const role = useAction(['people'], ({ source, to }: { source: string; to: string }) =>
    call('PUT', `/v1/sources/${source}/roles/${person.id}`, emptySchema, {
      role: to === '' ? null : to,
    }),
  );
  const again = useAction(['people'], () =>
    call('POST', `/v1/people/${person.id}/invitation`, invitationSchema),
  );
  const busy = change.isPending || role.isPending || again.isPending;
  return (
    <tr>
      <td data-l="Name">
        <div>
          {person.name}
          {isMe && ' (you)'}
          <span className="sub">{person.email ?? 'No email yet'}</span>
        </div>
      </td>
      <td data-l="Role">
        <div>
          {person.is_admin
            ? 'Admin, on every database'
            : session.sources.map((source) => (
                <label key={source.id} className="role">
                  <span className="m">{source.name}</span>
                  <select
                    value={person.roles.find(({ source_id: id }) => id === source.id)?.role ?? ''}
                    disabled={busy || person.disabled}
                    onChange={(event) => {
                      role.mutate({ source: source.id, to: event.target.value });
                    }}
                  >
                    {ROLES.map(([value, words]) => (
                      <option key={value} value={value}>
                        {words}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
          <Problem error={change.error ?? role.error ?? again.error} />
        </div>
      </td>
      <td data-l="State">{person.disabled ? 'Disabled' : person.joined ? 'Active' : 'Invited'}</td>
      <td className="more">
        {!isMe && (
          <span className="acts">
            {!person.disabled && (
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => {
                  again.mutate(undefined, { onSuccess: onInvited });
                }}
              >
                {person.joined ? 'New password link' : 'New link'}
                <span className="vh"> for {person.name}</span>
              </button>
            )}
            {!person.disabled && (
              <Confirm
                label={person.is_admin ? 'Take admin away' : 'Make admin'}
                ask={
                  person.is_admin
                    ? 'They keep only the roles they were given.'
                    : 'They can then do everything, on every database.'
                }
                yes={person.is_admin ? 'Take it away' : 'Make them admin'}
                busy={busy}
                run={() => {
                  change.mutate({ is_admin: !person.is_admin });
                }}
              />
            )}
            {person.disabled ? (
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => {
                  change.mutate({ disabled: false });
                }}
              >
                Enable<span className="vh"> {person.name}</span>
              </button>
            ) : (
              <Confirm
                label="Disable"
                ask="Their sessions end and their copies close within a minute."
                yes="Disable them"
                busy={busy}
                run={() => {
                  change.mutate({ disabled: true });
                }}
              />
            )}
          </span>
        )}
      </td>
    </tr>
  );
}
