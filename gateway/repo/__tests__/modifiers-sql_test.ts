import { describe, expect, test, vi } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';
import type { Modifier } from '@floway-dev/gateway-contracts';

const rule = (id: string): Modifier => ({
  id,
  name: id,
  stage: 'input',
  enabled: true,
  expression: 'compact(text, int(params.limit))',
  params: { limit: '50' },
});

describe.each([
  ['memory', () => Promise.resolve(new InMemoryRepo())],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
] as const)('modifier configuration (%s)', (_label, createRepo) => {
  test('reads a conservative activation hint alongside the effective settings without exposing CEL', async () => {
    const repo = await createRepo();
    const settings = () => repo.clientSettings.getAuthenticationSettings(1, 'api-key');
    const layers = { global: {}, user: { randomizeUpstreams: true }, key: { streamItemSerialization: 'always' } };
    await repo.clientSettings.save('user', '1', layers.user);
    await repo.clientSettings.save('key', 'api-key', { streamItemSerialization: 'always' });
    expect(await settings()).toEqual({ layers, modifiersEnabled: false });
    await repo.modifiers.save({ revision: 0, modifiers: [{ ...rule('draft'), enabled: false }] });
    expect(await settings()).toEqual({ layers, modifiersEnabled: true });
    await repo.modifiers.save({ revision: 1, modifiers: [rule('active')] });
    expect(await settings()).toEqual({ layers, modifiersEnabled: true });
    expect(await repo.clientSettings.getEffectiveLayers(1, 'api-key')).toEqual(layers);
    await repo.modifiers.save({ revision: 2, modifiers: [] });
    expect(await settings()).toEqual({ layers, modifiersEnabled: false });
  });

  test('replaces the ordered chain atomically and rejects stale editors', async () => {
    const repo = await createRepo();
    const initial = await repo.modifiers.get();
    expect(initial).toEqual({ revision: 0, modifiers: [] });
    const replacement = [rule('first'), { ...rule('second'), enabled: false }];
    const result = await repo.modifiers.save({ ...initial, modifiers: replacement });
    expect(result).toEqual({ revision: 1, modifiers: replacement });
    const [one, two] = await Promise.all([
      repo.modifiers.save({ revision: 1, modifiers: replacement.toReversed() }),
      repo.modifiers.save({ revision: 1, modifiers: [rule('other')] }),
    ]);
    expect([one, two].filter(value => value === null)).toHaveLength(1);
    const current = await repo.modifiers.get();
    expect(current).toEqual(one ?? two);
    expect(current.revision).toBe(2);
    expect(await repo.modifiers.save({ revision: 2, modifiers: [] })).toEqual({ revision: 3, modifiers: [] });
    expect(await repo.modifiers.save(initial)).toBeNull();
    expect(await repo.modifiers.get()).toEqual({ revision: 3, modifiers: [] });
  });

  test('isolates stored parameters from changes to returned data and the caller’s input', async () => {
    const repo = await createRepo();
    const script = rule('limit');
    const saved = await repo.modifiers.save({ revision: 0, modifiers: [script] });
    script.params.limit = '100';
    saved!.modifiers[0]!.params.limit = '200';
    const read = await repo.modifiers.get();
    read.modifiers[0]!.params.limit = '300';
    expect(await repo.modifiers.get()).toEqual({ revision: 1, modifiers: [rule('limit')] });
  });
});

test('a reopened database keeps the selected script order and fails on corrupt configuration', async () => {
  const db = await createSqliteTestDb();
  const scripts = [rule('b'), rule('a')];
  await new SqlRepo(db).modifiers.save({ revision: 0, modifiers: scripts });
  const reopened = new SqlRepo(db);
  expect(await reopened.modifiers.get()).toEqual({ revision: 1, modifiers: scripts });
  await db.prepare('UPDATE modifier_config SET modifiers_json = ?').bind('[{}]').run();
  await expect(reopened.modifiers.get()).rejects.toThrow();
  await db.prepare('UPDATE modifier_config SET modifiers_json = ?').bind('[').run();
  expect((await reopened.clientSettings.getAuthenticationSettings(1, 'api-key')).modifiersEnabled).toBe(true);
  await expect(reopened.modifiers.get()).rejects.toThrow('modifier_config.modifiers_json is malformed');
  await db.prepare('DELETE FROM modifier_config').run();
  await expect(reopened.modifiers.get()).rejects.toThrow('modifier_config singleton row missing');
  await expect(reopened.clientSettings.getAuthenticationSettings(1, 'api-key')).rejects.toThrow('modifier_config singleton row missing');
});

test('an empty modifier chain incurs no separate SQL query when loading authentication settings', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  const prepare = vi.spyOn(db, 'prepare');
  expect(await repo.clientSettings.getAuthenticationSettings(1, 'api-key')).toEqual({
    layers: { global: {}, user: {}, key: {} },
    modifiersEnabled: false,
  });
  expect(prepare).toHaveBeenCalledOnce();
});
