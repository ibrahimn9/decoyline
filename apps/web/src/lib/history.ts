import type { HistoryEntry } from '@decoyline/contracts';

import { kindName } from './words.ts';

/** What each entry says, after the name of who did it. `#` is what it was done to. */
export const WORDS: Readonly<Record<string, string>> = {
  'source.added': 'connected #',
  'source.changed': 'changed the settings of #',
  'source.read_requested': 'asked to read # again',
  'source.read_failed': 'couldn’t read #',
  'source.mask_key_requested': 'asked for a new masking key for #',
  'source.mask_key_changed': 'made a new masking key for #',
  'source.removal_requested': 'asked to remove #',
  'source.removed': 'removed #',
  'column.needs_review': 'set # back to Needs review',
  'column.masked': 'masked #',
  'column.kept': 'kept #',
  'column.left_out': 'left out #',
  'object.kept': 'kept the definition of #',
  'object.left_out': 'left out the definition of #',
  'slice.changed': 'changed the slice, which starts from #',
  'link.added': 'added the link #',
  'link.removed': 'removed the link #',
  'link.mode': 'changed how the slice uses the link #',
  'refresh.requested': 'started a refresh of #',
  'refresh.cancel_requested': 'cancelled the refresh of #',
  'refresh.released': 'released a refresh of #',
  'refresh.failed': 'couldn’t finish a refresh of #',
  'refresh.cancelled': 'stopped a refresh of #',
  'refresh.withdrawn': 'withdrew a refresh of #',
  'copy.requested': 'made the copy #',
  'copy.ready': 'finished the copy #',
  'copy.changed': 'changed the copy #',
  'copy.password_renewed': 'made a new password for the copy #',
  'copy.reset_requested': 'asked to start the copy # over',
  'copy.reset': 'started the copy # over',
  'copy.delete_requested': 'asked to delete the copy #',
  'copy.deleted': 'deleted the copy #',
  'copy.failed': 'couldn’t make the copy #',
  'token.created': 'made the token #',
  'token.revoked': 'revoked the token #',
  'role.given': 'gave a role to #',
  'role.removed': 'took the role of # away',
};

export interface Line {
  who: string;
  before: string;
  subject: string;
  after: string;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
const inside = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;

/** An entry in words. An action that isn't known here is still shown, as it is written. */
export function line({ action, subject, details, by }: HistoryEntry): Line {
  // Nobody asked for these: production had changed.
  const words =
    action === 'source.changed' && by === null
      ? 'found that # changed in production'
      : (WORDS[action] ?? `${action.replaceAll('_', ' ')} #`);
  const [before = '', after = ''] = words.split('#');
  const kind = text(inside(details.to, 'mask_kind'));
  const reason = text(details.reason) ?? text(inside(details.to, 'reason'));
  const role = text(details.role);
  const nobody = action === 'refresh.requested' ? 'The schedule' : 'Decoyline';
  return {
    who: by === null ? nobody : by.kind === 'token' ? `The token ${by.name}` : by.name,
    before: before.trim(),
    subject,
    after: [
      after.trim(),
      kind !== null && `with ${kindName(kind).toLowerCase()}`,
      role !== null && `as ${role}`,
      reason !== null && `“${reason}”`,
    ]
      .filter(Boolean)
      .join(' '),
  };
}
