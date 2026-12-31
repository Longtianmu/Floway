import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { runCutover } from '../scripts/run-d1-cutover.mjs';
import { bookmarkWindowMs, waitForStableBookmark } from '../scripts/stable-bookmark.mjs';

const id = n => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`;
const previous = id(1);
const maintenance = id(2);
const app = id(3);
const dbId = id(4);
const sha = 'a'.repeat(40);
const previousSha = 'b'.repeat(40);
const files = ['old.sql', 'first.sql', 'second.sql'];

function scenario(t, fault = '') {
  const directory = mkdtempSync(join(tmpdir(), 'floway-cutover-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const record = {
    worker: 'example', origin: 'https://example.test', databaseName: 'production', databaseId: dbId,
    previousVersion: previous, previousRevision: previousSha, previousMigration: files[0],
    maintenanceVersion: maintenance, applicationVersion: app, revision: sha,
  };
  const dashboard = fault.startsWith('dashboard');
  if (dashboard) record.previousSourceVersion = id(5);
  let current = previous;
  let message = previousSha;
  let generation = 10;
  let ledger = files.slice(0, 1);
  const mutations = [];
  const stages = [];
  const run = async (args, options = {}) => {
    if (args[0] === process.execPath) {
      const script = basename(args[1]);
      if (script === 'capture-bookmark.mjs') {
        assert.ok(options.timeout > bookmarkWindowMs);
        if (fault === 'bookmark' || fault === 'dashboard-bookmark') throw new Error('Cannot capture bookmark');
        writeFileSync(args[3], '{"bookmark":"original-bookmark"}');
      } else if (script === 'check-worker.mjs') {
        if (args[2] === 'ready') {
          assert.equal(current, app);
          if (fault === 'readiness') throw new Error('Origin unavailable');
        } else {
          assert.equal(current, maintenance);
          if (args[2] === 'maintenance-ready') assert.deepEqual(ledger, files);
        }
      } else assert.fail(`Unexpected helper: ${script}`);
      return '';
    }
    if (args[1] === 'run') {
      assert.equal(args[2], 'db:migrate:remote');
      assert.equal(options.env.FLOWAY_MAINTENANCE_VERSION_ID, maintenance);
      assert.equal(current, maintenance);
      mutations.push('migrate');
      if (fault === 'migration-timeout') throw new Error('Lost D1 response before observing its ledger row');
      if (['partial', 'operator', 'restore-noop', 'restore-bookmark'].includes(fault)) {
        ledger.push(files[1]);
        if (fault === 'operator') generation++;
        throw new Error('Second migration failed');
      }
      ledger = [...files];
      return '';
    }
    if (args[1] === 'jiti') {
      assert.equal(args.at(-1), 'deploy');
      assert.deepEqual(ledger, files);
      return '';
    }
    assert.deepEqual(args.slice(0, 2), ['pnpm', 'wrangler']);
    if (args[2] === 'deployments') {
      return JSON.stringify({ id: id(generation), annotations: { 'workers/message': message }, versions: [{ version_id: current, percentage: 100 }] });
    }
    if (args[2] === 'versions' && args[3] === 'view') {
      const version = args[4];
      const live = dashboard && version === previous;
      const bindings = [{ name: 'DB', type: 'd1', id: fault === 'wrong-db' && version === app ? id(500) : dbId }];
      if (live && fault === 'dashboard-bindings') bindings.push({ name: 'EXTRA', type: 'kv_namespace', id: id(6) });
      return JSON.stringify({
        id: version,
        metadata: { source: live ? 'dash' : 'wrangler' },
        annotations: live ? {} : version === maintenance
          ? { 'workers/tag': 'floway-d1-maintenance', 'workers/message': `Temporary maintenance (HTTP 503) for ${sha}` }
          : { 'workers/message': version === app || fault === 'dashboard-source' ? sha : previousSha },
        resources: {
          bindings,
          script: { etag: live && fault === 'dashboard-code' ? 'different' : 'original', placement_mode: live ? 'smart' : undefined },
          script_runtime: { migration_tag: live && fault === 'dashboard-runtime' ? 'v3' : 'v2' },
        },
      });
    }
    if (args[2] === 'versions' && args[3] === 'deploy') {
      const [version, percentage] = args[4].split('@');
      assert.equal(percentage, '100%');
      mutations.push(version);
      current = version;
      generation++;
      message = args.at(-1);
      if (fault === 'accepted-timeout' && version === app) throw new Error('HTTP response lost after activation');
      return '';
    }
    if (args[2] === 'd1' && args[3] === 'execute') {
      const result = args.includes("SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'")
        ? [{ name: 'd1_migrations' }] : ledger.map(name => ({ name }));
      return JSON.stringify([{ success: true, results: result }]);
    }
    if (args[2] === 'd1' && args[3] === 'time-travel') {
      assert.equal(current, maintenance);
      assert.deepEqual(args.slice(4), ['restore', 'production', '--bookmark', 'original-bookmark', '--json']);
      mutations.push('restore');
      if (fault !== 'restore-noop') ledger = files.slice(0, 1);
      return JSON.stringify({ bookmark: fault === 'restore-bookmark' ? 'wrong' : 'original-bookmark', previous_bookmark: 'undo-bookmark' });
    }
    if (args[2] === 'triggers') {
      assert.equal(current, app);
      mutations.push('triggers');
      return '';
    }
    assert.fail(`Unexpected command: ${args.join(' ')}`);
  };
  const config = { name: 'example', d1_databases: [{ binding: 'DB', database_name: 'production', database_id: dbId }] };
  const verifyPrevious = fault === 'public-reads' ? undefined : async () => {
    assert.equal(current, previous);
    assert.deepEqual(ledger, files.slice(0, 1));
  };
  return { execute: (preflightOnly = false) => runCutover({ record, directory, config, files, run, note: stage => stages.push(stage), verifyPrevious, preflightOnly }), mutations, stages };
}

test('holds maintenance through migrations and verifies the activated application', async t => {
  const s = scenario(t);
  await s.execute();
  assert.deepEqual(s.mutations, [maintenance, 'migrate', app, 'triggers']);
  assert.equal(s.stages.at(-1), 'complete');
});
test('waits through late settlements until two consecutive D1 bookmarks agree', async () => {
  let elapsed = 0;
  const reads = [];
  const stable = await waitForStableBookmark(timeout => {
    reads.push(elapsed);
    assert.equal(timeout, bookmarkWindowMs - elapsed);
    elapsed += 19_000;
    return elapsed < 70_000 ? String(elapsed) : 'settled';
  }, () => elapsed, async ms => { elapsed += ms; });
  assert.equal(stable, 'settled');
  assert.deepEqual(reads, [0, 25_000, 50_000, 75_000, 100_000]);
});

test('refuses a continuously changing D1 bookmark when the drain window expires', async () => {
  let elapsed = 0;
  await assert.rejects(waitForStableBookmark(timeout => {
    elapsed += Math.min(45_000, timeout);
    return String(elapsed);
  }, () => elapsed, async ms => { elapsed += ms; }), /No stable D1 bookmark/);
  assert.equal(elapsed, 180_000);
});

test('failure before database changes returns traffic to the prior worker', async t => {
  const s = scenario(t, 'bookmark');
  await assert.rejects(s.execute(), /Cannot capture bookmark/);
  assert.deepEqual(s.mutations, [maintenance, previous]);
  assert.equal(s.stages.at(-1), 'recovered-previous');
});
test('keeps the live dashboard version for rollback after verifying its stamped source', async t => {
  const s = scenario(t, 'dashboard-bookmark');
  await assert.rejects(s.execute(), /Cannot capture bookmark/);
  assert.deepEqual(s.mutations, [maintenance, previous]);
  assert.equal(s.stages.at(-1), 'recovered-previous');
});
for (const fault of ['dashboard-source', 'dashboard-code', 'dashboard-runtime', 'dashboard-bindings']) {
  test(`rejects a mismatched dashboard deployment before switching traffic (${fault})`, async t => {
    const s = scenario(t, fault);
    await assert.rejects(s.execute(), /Unexpected version metadata|does not match/);
    assert.deepEqual(s.mutations, []);
  });
}
test('partial migration restores and verifies the bookmark before reverting the worker', async t => {
  const s = scenario(t, 'partial');
  await assert.rejects(s.execute(), /Second migration failed/);
  assert.deepEqual(s.mutations, [maintenance, 'migrate', 'restore', previous]);
  assert.equal(s.stages.at(-1), 'recovered-previous');
});
test('a new deployment of the same maintenance version belongs to the operator', async t => {
  const s = scenario(t, 'operator');
  await assert.rejects(s.execute(), AggregateError);
  assert.deepEqual(s.mutations, [maintenance, 'migrate']);
  assert.equal(s.stages.at(-1), 'recovery-uncertain');
});
test('a lost activation reply reconciles to the already-serving new application', async t => {
  const s = scenario(t, 'accepted-timeout');
  await s.execute();
  assert.deepEqual(s.mutations, [maintenance, 'migrate', app, 'triggers']);
  assert.equal(s.stages.at(-1), 'complete');
});
test('a readiness failure after activation cannot roll the database back past admitted writes', async t => {
  const s = scenario(t, 'readiness');
  await assert.rejects(s.execute(), AggregateError);
  assert.deepEqual(s.mutations, [maintenance, 'migrate', app]);
});
for (const fault of ['restore-noop', 'restore-bookmark']) {
  test(`failed D1 recovery (${fault}) cannot publish the old version over the migrated schema`, async t => {
    const s = scenario(t, fault);
    await assert.rejects(s.execute(), AggregateError);
    assert.deepEqual(s.mutations, [maintenance, 'migrate', 'restore']);
  });
}
test('fails before changing traffic when staged DB bindings disagree', async t => {
  const s = scenario(t, 'wrong-db');
  await assert.rejects(s.execute(), /Unexpected version metadata/);
  assert.deepEqual(s.mutations, []);
});

test('an indeterminate migration request restores the fresh bookmark even before its ledger row is visible', async t => {
  const s = scenario(t, 'migration-timeout');
  await assert.rejects(s.execute(), /Lost D1 response/);
  assert.deepEqual(s.mutations, [maintenance, 'migrate', 'restore', previous]);
});

test('preflight performs the same production and metadata checks without changing traffic', async t => {
  const s = scenario(t);
  await s.execute(true);
  assert.deepEqual(s.mutations, []);
  assert.deepEqual(s.stages, ['preflight']);
});

test('preflight verifies the public health and D1 readiness endpoints without admin credentials', async t => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async url => {
    paths.push(url.pathname);
    if (url.pathname === '/api/health') return Response.json({ status: 'ok', service: 'floway' });
    if (url.pathname === '/api/deployment-readiness') return Response.json({ ready: true });
    return new Response(null, { status: 401 });
  });
  const s = scenario(t, 'public-reads');
  await s.execute(true);
  assert.deepEqual(paths.toSorted(), ['/api/deployment-readiness', '/api/health']);
  assert.deepEqual(s.mutations, []);
});
