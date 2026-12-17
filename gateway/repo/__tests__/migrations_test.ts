import { test } from 'vitest';

import { createSqlJsDatabase, createSqliteTestDb, migrationSqlByFilename } from './test-sqlite.ts';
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

test('migration 0114 drops responses_upstream_links and its response-id index while preserving snapshot and prefix-state tables', async () => {
  const db = await createSqliteTestDb();
  const dropped = await db.prepare(
    `SELECT type, name FROM sqlite_master
     WHERE name IN ('responses_upstream_links', 'idx_upstream_responses_state_response')`,
  ).all<{ type: string; name: string }>();
  assertEquals(dropped.results, []);

  const kept = await db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name IN ('responses_snapshots', 'upstream_responses_state')
     ORDER BY name`,
  ).all<{ name: string }>();
  assertEquals(kept.results.map(row => row.name), ['responses_snapshots', 'upstream_responses_state']);
});

test('migration 0115 renames legacy *.Audit access permissions while preserving other permissions and boolean values', async () => {
  const db = await createSqlJsDatabase();
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === '0115_rename_access_permissions.sql') break;
    db.run(sql);
  }
  db.run(
    `INSERT INTO access_records (principal_type, principal_id, scope_json, scope_key, sort_order, values_json, created_at, updated_at)
     VALUES
       ('user', 2, '{"kind":"upstreams"}', 'upstreams', 0, '{"Model.Use":true,"Upstream.Audit":true,"Upstream.Edit":"models"}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('group', 3, '{"kind":"users"}', 'users', 0, '{"User.Audit":false,"Permission.Audit":true}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('user', 2, '{"kind":"self"}', 'self', 0, '{"Permission.Audit":false}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  );
  const migrationSql = migrationSqlByFilename.find(([filename]) => filename === '0115_rename_access_permissions.sql')![1];
  db.run(migrationSql);

  const [result] = db.exec('SELECT scope_key, values_json FROM access_records ORDER BY id');
  const rows = result!.values.map(([scopeKey, valuesJson]) => [scopeKey, JSON.parse(String(valuesJson))]);
  assertEquals(rows, [
    ['upstreams', { 'Model.Use': true }],
    ['upstreams', { 'Model.Use': true, 'Upstream.Edit': 'models', 'Upstream.View': true }],
    ['users', { 'User.ViewStats': false, 'Permission.View': true }],
    ['self', { 'Permission.View': false }],
  ]);
});

test('migration 0116 retires capture dump records and their files while keeping other dump records', async () => {
  const db = await createSqlJsDatabase();
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === '0116_retire_inline_dump_captures.sql') break;
    db.run(sql);
  }
  const insert = (id: string, upstreamDescriptor: string | null): void => {
    // A dump row may only reference files that were staged for it first.
    if (upstreamDescriptor !== null) {
      db.run(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         VALUES (json_extract('${upstreamDescriptor}', '$.key'), 'dump-response-upstream', json_array('key_x', '${id}'), 'staged', 0)`,
      );
    }
    db.run(
      `INSERT INTO dump_records (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor, response_upstream_body_descriptor)
       VALUES ('key_x', '${id}', 1, NULL, '{}', '[]', NULL, NULL, NULL, ${upstreamDescriptor === null ? 'NULL' : `'${upstreamDescriptor}'`})`,
    );
  };
  insert('captured', '{"key":"dumps/v1/captured.resp.up.gz","type":"capture"}');
  insert('events', '{"key":"dumps/v1/events.resp.up.gz","type":"events"}');
  insert('plain', null);
  db.run(migrationSqlByFilename.find(([filename]) => filename === '0116_retire_inline_dump_captures.sql')![1]);

  const [records] = db.exec('SELECT id FROM dump_records ORDER BY id');
  assertEquals(records!.values.map(([id]) => id), ['events', 'plain']);
  const [files] = db.exec('SELECT file_key, state FROM spilled_files');
  assertEquals(files!.values, [['dumps/v1/captured.resp.up.gz', 'retired'], ['dumps/v1/events.resp.up.gz', 'owned']]);
});
