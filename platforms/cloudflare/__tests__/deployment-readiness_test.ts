import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';
import { getPlatformProxy, type PlatformProxy, unstable_splitSqlQuery as splitSqlQuery } from 'wrangler';

import worker from '../entry.ts';
import type { CloudflareEnv } from '../src/bootstrap.ts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { migrationsDir } from '@floway-dev/gateway-repo/migrations-dir';
import type { SqlDatabase } from '@floway-dev/platform';

test('deployment readiness checks the bound D1 schema before and after the model catalog migration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-readiness-'));
  let platform: PlatformProxy<{ DB: SqlDatabase }> | undefined;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const configPath = join(directory, 'wrangler.jsonc');
    await writeFile(configPath, JSON.stringify({
      name: 'floway-readiness-test', compatibility_date: '2025-01-01',
      d1_databases: [{ binding: 'DB', database_name: 'readiness', database_id: 'readiness' }],
    }));
    platform = await getPlatformProxy<{ DB: SqlDatabase }>({ configPath, persist: false, remoteBindings: false });
    const db = platform.env.DB;
    const env: CloudflareEnv = {
      DB: db,
      FILES: { put: vi.fn(), head: vi.fn(), get: vi.fn(), delete: vi.fn(), createMultipartUpload: vi.fn() },
      KV: { getWithMetadata: vi.fn(), put: vi.fn() },
      IMAGES: { input: vi.fn() },
      EXECUTION_DO: { idFromName: vi.fn(), get: vi.fn() },
    };
    const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} };
    const fetch = (path: string, method = 'GET') => worker.fetch(new Request(`https://floway.test${path}`, { method }), env, ctx);
    const check = async (ready: boolean) => {
      const response = await fetch('/api/deployment-readiness');
      expect(response.status).toBe(ready ? 200 : 503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ ready });
    };
    const health = await fetch('/api/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', service: 'floway' });
    expect((await fetch('/api/deployment-readiness', 'POST')).status).toBe(401);

    const files = (await readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort();
    // Keep authentication current so the pre-catalog request reaches the upstream query.
    const beforeCatalog = files.filter(name => name < '0102_' || name === '0102_user_quotas.sql' || name === '0103_quota_period_usage.sql'
      || name === '0124_user_email.sql' || name === '0126_external_identities.sql');
    const apply = async (files: string[]) => {
      if (!db.batch) throw new Error('Floway readiness test requires D1 batch support');
      for (const name of files) {
        const sql = await readFile(new URL(name, migrationsDir), 'utf8');
        await db.batch(splitSqlQuery(sql).map(statement => db.prepare(statement)));
      }
    };
    await apply(beforeCatalog);
    const session = await new SqlRepo(db).sessions.create(1, null);
    const listUpstreams = () => worker.fetch(new Request('https://floway.test/api/upstreams', {
      headers: { 'x-floway-session': session.id },
    }), env, ctx);
    await db.prepare(`INSERT INTO upstreams (id, provider, name, created_at, updated_at, hue, config_json)
      VALUES ('up_local', 'custom', 'Local catalog', '2026-01-01', '2026-01-01', 120, ?)`).bind(JSON.stringify({
      baseUrl: 'https://local.example', apiKey: 'test', endpoints: { openaiChatCompletions: {} },
      modelsFetch: { enabled: false, authStyle: 'bearer', endpoint: '/models' }, models: [], ingressHeadersRules: [],
    })).run();
    await check(false);
    const oldSchema = await listUpstreams();
    expect(oldSchema.status).toBe(500);
    expect(await oldSchema.text()).toMatch(/no such (table: upstream_models|column: kind)/);
    const settings = '0111_client_settings.sql';
    await apply(files.filter(name => !beforeCatalog.includes(name) && name < settings));
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: client_settings');
    const blobs = '0112_responses_item_blobs.sql';
    await apply(files.filter(name => name >= settings && name < blobs));
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: responses_item_blobs');
    const plugins = '0117_plugins.sql';
    await apply(files.filter(name => name >= blobs && name < plugins));
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: plugins');
    const storage = '0129_plugin_storage.sql';
    await apply(files.filter(name => name >= plugins && name < storage && !beforeCatalog.includes(name)));
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: plugin_kv');
    const scheduled = '0130_plugin_scheduled_jobs.sql';
    await apply(files.filter(name => name >= storage && name < scheduled));
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: plugin_scheduled_jobs');
    await apply(files.filter(name => name >= scheduled));
    await check(true);
    await db.prepare('ALTER TABLE api_keys RENAME COLUMN enabled TO disabled').run();
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such column: keys.enabled');
    await db.prepare('ALTER TABLE api_keys RENAME COLUMN disabled TO enabled').run();
    const migrated = await listUpstreams();
    const listing = await migrated.json();
    expect(migrated.status, JSON.stringify(listing)).toBe(200);
    expect(listing).toMatchObject([{ id: 'up_local', name: 'Local catalog' }]);
    await db.prepare('ALTER TABLE upstreams RENAME COLUMN kind TO provider').run();
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such column: u.kind');
    await db.prepare('ALTER TABLE upstreams RENAME COLUMN provider TO kind').run();
    await db.prepare('DROP TABLE upstream_models').run();
    await check(false);
    expect(String(errors.mock.lastCall?.[1])).toContain('no such table: upstream_models');
  } finally {
    errors.mockRestore();
    await platform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
