import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamManualModel, decodeUpstreamModel } from '../../src/repo/upstream-codecs.ts';
import { migrationSqlByFilename } from '../repo/test-sqlite.ts';
import { parseFlagOverridesWire } from '@floway-dev/upstream';

const MIGRATION = '0107_remove_custom_client_profile_and_system_role_flag.sql';

test('migration 0107 removes retired options and restores cached Custom flags with override precedence', () => {
  using db = new DatabaseSync(':memory:');
  const migration = migrationSqlByFilename.find(([filename]) => filename === MIGRATION)?.[1];
  if (migration === undefined) throw new Error(`Missing migration ${MIGRATION}`);
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) break;
    db.exec(sql);
  }

  const insertUpstream = db.prepare(`
    INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
    VALUES (?, ?, ?, '', '', ?, ?, 210)
  `);
  const insertModel = db.prepare(`
    INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
    VALUES (?, ?, ?, 'chat', ?, ?, ?)
  `);
  const baseUrl = 'https://relay.example';
  for (const [id, extraFlags] of [
    ['profile-defaults', {}],
    ['profile-overrides', { 'rewrite-disallowed-mid-conv-system-to-user': true, 'strip-billing-attribution': false }],
  ] as const) {
    insertUpstream.run(id, 'custom', id, JSON.stringify({ baseUrl, clientProfile: 'claude-code' }),
      JSON.stringify({ 'rewrite-all-system-to-user': true, ...extraFlags }));
    insertModel.run(id, 'auto', 'auto', 'auto', 0, JSON.stringify({
      enabledFlags: ['rewrite-all-system-to-user', 'rewrite-disallowed-mid-conv-system-to-user', 'vendor-qwen'],
    }));
  }

  const manualOverrides = { 'rewrite-disallowed-mid-conv-system-to-user': false, 'strip-billing-attribution': true };
  db.prepare(`
    INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
    VALUES ('profile-overrides', 0, 'manual', 'public', 'chat', ?)
  `).run(JSON.stringify({ flagOverrides: { 'rewrite-all-system-to-user': false, ...manualOverrides } }));
  insertModel.run('profile-overrides', 'public', 'manual', 'manual', 1, JSON.stringify({
    enabledFlags: ['strip-billing-attribution', 'vendor-qwen'],
  }));

  insertUpstream.run('native', 'claude-code', 'Native', '{}', '{}');
  insertModel.run('native', 'auto', 'auto', 'auto', 0, JSON.stringify({
    enabledFlags: ['rewrite-all-system-to-user', 'rewrite-disallowed-mid-conv-system-to-user'],
    flagOverrides: { 'rewrite-all-system-to-user': true, 'vendor-qwen': false },
  }));

  db.exec(migration);
  db.exec(migration);

  const upstream = db.prepare('SELECT config_json, flag_overrides FROM upstreams WHERE id = ?');
  const defaults = upstream.get('profile-defaults') as { config_json: string; flag_overrides: string };
  expect(JSON.parse(defaults.config_json)).toEqual({ baseUrl });
  expect(parseFlagOverridesWire(JSON.parse(defaults.flag_overrides))).toEqual({});
  const overrides = upstream.get('profile-overrides') as { flag_overrides: string };
  expect(parseFlagOverridesWire(JSON.parse(overrides.flag_overrides))).toEqual({
    'rewrite-disallowed-mid-conv-system-to-user': true,
    'strip-billing-attribution': false,
  });
  const manual = db.prepare('SELECT config_json FROM upstream_manual_models').get() as { config_json: string };
  expect(decodeUpstreamManualModel(manual.config_json, 'profile-overrides').flagOverrides).toEqual(manualOverrides);

  const storedModel = db.prepare('SELECT model_json, disabled FROM upstream_models WHERE upstream_id = ? AND model_id = ?');
  const readModel = (upstreamId: string, modelId = 'auto') => {
    const row = storedModel.get(upstreamId, modelId) as { model_json: string; disabled: number };
    return { model: decodeUpstreamModel(row.model_json, upstreamId), disabled: row.disabled };
  };
  expect(readModel('profile-defaults').model.enabledFlags).toEqual(new Set(['strip-billing-attribution', 'vendor-qwen']));
  expect(readModel('profile-overrides').model.enabledFlags).toEqual(new Set(['rewrite-disallowed-mid-conv-system-to-user', 'vendor-qwen']));
  const manualModel = readModel('profile-overrides', 'public');
  expect(manualModel.model.enabledFlags).toEqual(new Set(['strip-billing-attribution', 'vendor-qwen']));
  expect(manualModel.disabled).toBe(1);
  const native = readModel('native').model;
  expect(native.enabledFlags).toEqual(new Set(['rewrite-disallowed-mid-conv-system-to-user']));
  expect(native.flagOverrides).toEqual({ 'vendor-qwen': false });
});
