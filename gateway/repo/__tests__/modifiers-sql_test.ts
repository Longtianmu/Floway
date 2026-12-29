import { describe, expect, test } from 'vitest';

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
  await expect(reopened.modifiers.get()).rejects.toThrow('modifier_config.modifiers_json is malformed');
  await db.prepare('DELETE FROM modifier_config').run();
  await expect(reopened.modifiers.get()).rejects.toThrow('modifier_config singleton row missing');
});
