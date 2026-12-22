import { failPlan, findSource, finishPlan, readRules, startPlan } from '@decoyline/db';
import { makePlan } from '@decoyline/engine/plan';

import { openRules } from '../rules.ts';
import { describeFailure, limitsOf, maskSettingsOf, withOpenSource } from '../source.ts';
import type { SourceContext } from '../source.ts';

/**
 * Counts a slice by choosing its rows, and stores names, counts and reasons (FR-SLC-07). The keys
 * of the rows stay in this process and are gone when it ends.
 */
export async function makePlanOf(
  context: SourceContext,
  planId: string,
  signal?: AbortSignal,
): Promise<void> {
  const { pool } = context;
  const sourceId = await startPlan(pool, planId);
  if (sourceId === undefined) {
    context.logger.info({ plan_id: planId }, 'the plan was finished or deleted before it started');
    return;
  }
  const log = context.logger.child({ source_id: sourceId, plan_id: planId });
  const source = await findSource(pool, sourceId);
  const stored = await readRules(pool, sourceId);
  // A deleted source takes its plans with it.
  if (!source || !stored) return;
  try {
    const rules = await openRules(context, sourceId, stored);
    const limits = { rows: stored.rowLimit, keys: limitsOf(source).keys };
    const plan = await withOpenSource(context, source, signal, (session, maskKey, more) =>
      makePlan(session, rules, { maskKey, settings: maskSettingsOf(stored), limits, more }),
    );
    await finishPlan(pool, planId, plan);
    const { rows, problems, warnings } = plan;
    log.info({ rows, problems: problems.length, warnings: warnings.length }, 'made the plan');
  } catch (error) {
    // Stopped on purpose: the job fails, and runs again when the worker is back.
    if (signal?.aborted) {
      throw new Error('stopped before the plan was ready', { cause: error });
    }
    const { code, message } = describeFailure(error);
    if (code === 'internal') log.error({ err: error }, 'could not make the plan');
    else log.warn({ code }, 'could not make the plan');
    await failPlan(pool, planId, message);
  }
}
