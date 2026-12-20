import type { ProblemCode } from '@decoyline/contracts';
import { DecisionError, RequestError } from '@decoyline/db';
import type { DecisionErrorCode, RequestErrorCode } from '@decoyline/db';
import { ZodError } from 'zod';

import { ProblemError } from './problem.ts';

/** Refusals of our database code, as codes of LLD 6 §1. Their messages are ours already. */
const DECISIONS: Record<DecisionErrorCode, ProblemCode> = {
  not_found: 'not_found',
  reason_required: 'reason_required',
  names_only_in_kept: 'reason_required',
  mask_kind_required: 'invalid_request',
  mask_does_not_fit: 'mask_does_not_fit',
  mask_options_refused: 'mask_options_refused',
  cannot_be_copied: 'invalid_request',
  changed: 'column_changed',
  nothing_to_undo: 'invalid_request',
  out_of_range: 'invalid_request',
  no_primary_key: 'invalid_request',
  columns_dont_match: 'invalid_request',
  already_there: 'name_in_use',
  not_added_by_hand: 'invalid_request',
  link_cannot_be_cut: 'link_cannot_be_cut',
};

const REQUESTS: Record<RequestErrorCode, ProblemCode> = {
  not_found: 'not_found',
  no_slice: 'invalid_request',
  refresh_running: 'refresh_running',
  not_running: 'invalid_request',
  reason_required: 'reason_required',
  no_checked_refresh: 'no_checked_refresh',
  copy_limit_reached: 'copy_limit_reached',
  out_of_range: 'invalid_request',
  name_in_use: 'name_in_use',
};

export interface Known {
  code: ProblemCode;
  message: string;
  subjects: readonly string[];
}

/** An error we can describe without risk, or nothing: then the answer says only "internal". */
export function translate(error: unknown): Known | undefined {
  if (error instanceof ProblemError) return error;
  if (error instanceof DecisionError) {
    return { code: DECISIONS[error.code], message: error.message, subjects: error.subjects };
  }
  if (error instanceof RequestError) {
    return { code: REQUESTS[error.code], message: error.message, subjects: [] };
  }
  if (error instanceof ZodError) {
    // Paths and kinds of mistakes only: a message could repeat what was sent.
    const places = [...new Set(error.issues.map(({ path }) => path.join('.') || '(body)'))];
    return {
      code: 'invalid_request',
      message: `Check ${places.join(', ')}: ${[...new Set(error.issues.map(({ code }) => code.replaceAll('_', ' ')))].join(', ')}.`,
      subjects: places,
    };
  }
  return undefined;
}
