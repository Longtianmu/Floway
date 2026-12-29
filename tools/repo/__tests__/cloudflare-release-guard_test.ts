import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { guardCloudflareRelease } from '../src/cloudflare-release-guard.ts';
import { deploymentSchemaQuery } from '@floway-dev/gateway-repo/deployment-schema';
import { migrationsDir } from '@floway-dev/gateway-repo/migrations-dir';

const files = ['0102_upstream_models_table.sql', '0103_rename_upstream_kind.sql'];
const id = 'acd70845-a1f8-4279-bbba-6526011184bd';
const active = { versions: [{ version_id: id, percentage: 100 }] };
const target = { ledger: 'd1_migrations', databaseId: '3df19b14-bfad-4b5f-b70e-a0f430bb1e6a' };
const database = { name: 'DB', type: 'd1', id: target.databaseId };
const maintenance = {
  id, annotations: { 'workers/tag': 'floway-d1-maintenance' }, resources: { bindings: [database] },
};

const fixture = (applied: string[] | null, deployment: unknown = active, version: unknown = maintenance) => {
  const db = new DatabaseSync(':memory:');
  if (applied !== null) {
    db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    for (const name of applied) db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
  const calls: string[][] = [];
  const wrangler = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'd1') {
      expect(args.slice(0, -1)).toEqual(['d1', 'execute', 'DB', '--remote', '--command']);
      return [{ success: true, results: db.prepare(args.at(-1)!).all() }];
    }
    if (args[0] === 'deployments') {
      expect(args).toEqual(['deployments', 'status']);
      return deployment;
    }
    expect(args).toEqual(['versions', 'view', id]);
    return version;
  };
  return { db, wrangler, calls };
};

test('deploy refuses unapplied filenames even when a different migration used the same number', () => {
  const { wrangler, calls } = fixture(['0102_user_quotas.sql', files[1], '0104_done.sql']);
  expect(() => guardCloudflareRelease('deploy', files, target, wrangler)).toThrow(files[0]);
  expect(calls.map(args => args[0])).toEqual(['d1', 'd1']);
});

test('migrate needs no maintenance when every local migration is applied', () => {
  const { wrangler, calls } = fixture(['0102_user_quotas.sql', ...files.toReversed()]);
  guardCloudflareRelease('migrate', files, target, wrangler);
  expect(calls.map(args => args[0])).toEqual(['d1', 'd1']);
});

test('deployment validates the real model schema even when all migration filenames are recorded', () => {
  const migrations = readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
  const { db, wrangler, calls } = fixture([...migrations, 'an_additional_compatible_migration.sql']);
  const legacyFiles = migrations.filter(name => name < '0102_' || name === '0102_user_quotas.sql' || name === '0103_quota_period_usage.sql');
  const apply = (name: string) => db.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  legacyFiles.forEach(apply);
  const deploy = () => guardCloudflareRelease('deploy', migrations, target, wrangler);
  expect(deploy).toThrow('no such table: upstream_models');
  migrations.filter(name => !legacyFiles.includes(name)).forEach(apply);
  deploy();
  expect(calls.at(-1)).toEqual(['d1', 'execute', 'DB', '--remote', '--command', deploymentSchemaQuery]);
  db.exec('ALTER TABLE upstreams RENAME COLUMN kind TO provider');
  expect(deploy).toThrow('no such column: u.kind');
  db.close();
});

test('deployment checks the schema after upgrading a database that already has the quota migration numbered 0123', () => {
  const migrations = readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
  const { db, wrangler } = fixture(migrations);
  const apply = (name: string) => db.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  const deploy = () => guardCloudflareRelease('deploy', migrations, target, wrangler);
  const existing = migrations.filter(name => name < '0123_' || name === '0123_user_quota_hard_limit.sql');
  existing.forEach(apply);
  expect(deploy).toThrow('no such table: dump_record_blobs');
  const pending = migrations.filter(name => !existing.includes(name));
  pending.filter(name => name < '0126_').forEach(apply);
  expect(deploy).toThrow('no such table: external_identities');
  pending.filter(name => name >= '0126_').forEach(apply);
  deploy();
  db.exec('ALTER TABLE users RENAME COLUMN email TO missing_email');
  expect(deploy).toThrow('no such column: users.email');
  db.exec('ALTER TABLE users RENAME COLUMN missing_email TO email');
  db.exec('ALTER TABLE site_settings RENAME COLUMN offload_large_request_fields TO missing_offload');
  expect(deploy).toThrow('no such column: site_settings.offload_large_request_fields');
  db.close();
});

test('a fresh D1 with no ledger allows migration only in maintenance and preserves its empty schema', () => {
  const { db, wrangler, calls } = fixture(null);
  expect(() => guardCloudflareRelease('deploy', files, target, wrangler)).toThrow(files[0]);
  guardCloudflareRelease('migrate', files, target, wrangler);
  expect(calls.map(args => args[0])).toEqual(['d1', 'd1', 'deployments', 'versions']);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
});

test.each([
  { versions: [] },
  { versions: [{ version_id: id, percentage: 99 }] },
  { versions: [{ version_id: id, percentage: 100 }, { version_id: 'old', percentage: 0 }] },
])('pending migrations reject partial or ambiguous traffic allocation', deployment => {
  const { wrangler, calls } = fixture([], deployment);
  expect(() => guardCloudflareRelease('migrate', files, target, wrangler)).toThrow('100%');
  expect(calls.at(-1)).toEqual(['deployments', 'status']);
});

test.each([
  { ...maintenance, id: 'another' },
  { id, annotations: { 'workers/message': 'floway-d1-maintenance' } },
  { id, annotations: { 'workers/tag': 'floway-d1-maintenance-copy' } },
])('pending migrations check the exact tag and id on the version serving traffic', version => {
  const { wrangler, calls } = fixture([], { ...active, annotations: maintenance.annotations }, version);
  expect(() => guardCloudflareRelease('migrate', files, target, wrangler)).toThrow('tagged');
  expect(calls.at(-1)).toEqual(['versions', 'view', id]);
});

test.each([
  { bindings: [] },
  { bindings: [{ ...database, name: 'OTHER' }] },
  { bindings: [{ ...database, type: 'kv_namespace' }] },
  { bindings: [{ ...database, id: 'a-different-production-database' }] },
  { bindings: [database, { ...database, id: 'ambiguous' }] },
])('pending migrations require the active maintenance DB binding to match the migration target', ({ bindings }) => {
  const { wrangler } = fixture([], active, { ...maintenance, resources: { bindings } });
  expect(() => guardCloudflareRelease('migrate', files, target, wrangler)).toThrow('DB binding');
});

test('an explicitly selected maintenance version rejects an earlier version carrying the same tag', () => {
  const { wrangler } = fixture([]);
  expect(() => guardCloudflareRelease('migrate', files, { ...target, maintenanceVersionId: 'fresh-upload' }, wrangler))
    .toThrow('differs from the requested version');
  guardCloudflareRelease('migrate', files, { ...target, maintenanceVersionId: id }, wrangler);
});

test('the guard propagates Wrangler errors and refuses malformed ledger results', () => {
  const error = new Error('Cloudflare connection failed');
  expect(() => guardCloudflareRelease('deploy', files, target, () => { throw error; })).toThrow(error);
  expect(() => guardCloudflareRelease('deploy', files, target, () => [{ success: false, results: [] }])).toThrow('invalid D1');
  expect(() => guardCloudflareRelease('deploy', files, target, () => [{ success: true, results: [] }])).toThrow('whether');
  const { wrangler } = fixture([]);
  const malformed = (args: string[]) => args.at(-1)?.startsWith('SELECT name')
    ? [{ success: true, results: [{ name: null }] }] : wrangler(args);
  expect(() => guardCloudflareRelease('deploy', files, target, malformed)).toThrow('invalid migration filename');
});
