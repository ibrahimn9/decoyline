import type { StoredRules } from '@decoyline/db';
import { columnId, objectRuleKey } from '@decoyline/engine/plan';
import type { SliceRules } from '@decoyline/engine/plan';
import { openRowKeys } from '@decoyline/runtime/secrets';

import type { SourceContext } from './source.ts';

/** Stored decisions as the engine wants them, with the keys of always-included rows opened. */
export async function openRules(
  { keys }: Pick<SourceContext, 'keys'>,
  sourceId: string,
  stored: StoredRules,
): Promise<SliceRules> {
  const { rootTableId, root, share, sealedAlwaysInclude, columns, links, objects } = stored;
  return {
    root,
    share,
    alwaysInclude:
      sealedAlwaysInclude === null
        ? []
        : await openRowKeys(keys, sealedAlwaysInclude, { sourceId, tableId: rootTableId }),
    columns: new Map(
      columns.map(({ schema, table, column, ...rule }) => [columnId(schema, table, column), rule]),
    ),
    links,
    objects: new Map(
      objects.map(({ kind, identity, ...rule }) => [objectRuleKey(kind, identity), rule]),
    ),
  };
}
