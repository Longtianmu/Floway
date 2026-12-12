import { test } from 'vitest';

import { migrationSqlByFilename } from './test-sqlite.ts';
import { assertEquals } from '@floway-dev/test-utils';

// The migration ledger uses full filenames. Preserve the identities already
// shipped by main and enhanced while requiring unique prefixes for new files.
const MIGRATIONS_WITH_SHARED_PREFIX: ReadonlySet<string> = new Set([
  '0011_drop_models_cache_v2.sql',
  '0011_usage_cost_snapshot.sql',
  '0025_drop_messages_count_tokens.sql',
  '0025_responses_item_metadata.sql',
  '0102_upstream_models_table.sql',
  '0102_user_quotas.sql',
  '0103_quota_period_usage.sql',
  '0103_rename_upstream_kind_and_search_backend.sql',
  '0107_remove_custom_client_profile_and_system_role_flag.sql',
  '0107_rename_custom_tool_shim_flag.sql',
]);

test('every migration file has a unique numeric prefix', () => {
  const byPrefix = new Map<string, string[]>();
  for (const [filename] of migrationSqlByFilename) {
    const match = /^(\d{4})_/.exec(filename);
    assertEquals(match !== null, true, `migration filename must start with NNNN_: ${filename}`);
    const prefix = match![1];
    const bucket = byPrefix.get(prefix) ?? [];
    bucket.push(filename);
    byPrefix.set(prefix, bucket);
  }
  const collisions = [...byPrefix.entries()]
    .map(([, bucket]) => bucket)
    .filter(bucket => bucket.length > 1 && bucket.some(filename => !MIGRATIONS_WITH_SHARED_PREFIX.has(filename)));
  assertEquals(collisions, [], `duplicate migration numbers: ${JSON.stringify(collisions)}`);
});
