import { expect, test } from 'vitest';

import { accessRecordInputSchema, administratorPermissions } from '../src/index.ts';

test('Modifier.Manage requires direct administrator authentication', () => {
  expect(administratorPermissions({ isAdmin: true }, false)['Modifier.Manage']).toBe(true);
  expect(administratorPermissions({ isAdmin: true }, true)['Modifier.Manage']).toBe(false);
  expect(administratorPermissions({ isAdmin: false }, false)['Modifier.Manage']).toBe(false);
});

test('an access record cannot delegate Modifier.Manage', () => {
  for (const kind of ['user', 'group']) {
    const result = accessRecordInputSchema.safeParse({
      principal: { kind, id: 1 },
      scope: { kind: 'self' },
      sortOrder: 0,
      values: { 'Permission.View': true, 'Modifier.Manage': true },
    });
    expect(result.success).toBe(false);
  }
});
