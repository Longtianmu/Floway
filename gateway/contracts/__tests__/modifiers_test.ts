import { describe, expect, test } from 'vitest';

import {
  MODIFIER_LIMITS,
  MODIFIER_TEMPLATES,
  modifierConfigSchema,
  modifierPreviewInputSchema,
} from '../src/modifiers.ts';

describe('modifier contracts', () => {
  const modifiers = MODIFIER_TEMPLATES.map(template => ({ ...template, enabled: false, name: template.id }));
  const config = { revision: 0, modifiers };

  test('accepts each editable template with an independent stable ID', () => {
    expect(modifierConfigSchema.parse(config)).toEqual(config);
    expect(modifierConfigSchema.parse({ revision: 1, modifiers: [] }).modifiers).toEqual([]);
  });

  test('rejects invalid identity, extra authority, duplicate IDs and oversized parameters in both paths', () => {
    const entry = modifiers[0]!;
    for (const invalid of [
      { ...entry, id: '' },
      { ...entry, name: ' ' },
      { ...entry, admin: true },
      { ...entry, expression: ' '.repeat(8) },
      { ...entry, params: { constructor: 'test' } },
      { ...entry, params: { text: 'x'.repeat(MODIFIER_LIMITS.paramValue + 1) } },
    ]) {
      expect(modifierConfigSchema.safeParse({ revision: 0, modifiers: [invalid] }).success).toBe(false);
    }
    const duplicate = [entry, { ...entry, name: 'other' }];
    expect(modifierConfigSchema.safeParse({ revision: 0, modifiers: duplicate }).success).toBe(false);
    expect(modifierPreviewInputSchema.safeParse({
      text: 'hello',
      model: 'demo',
      decision: true,
      modifiers: duplicate,
    }).success).toBe(false);
  });

  test('enforces the aggregate byte limit for multibyte input below individual field limits', () => {
    const large = Array.from({ length: 16 }, (_, id) => ({
      ...modifiers[0],
      id: String(id),
      expression: '文'.repeat(6000),
    }));
    expect(modifierConfigSchema.safeParse({ revision: 0, modifiers: large }).success).toBe(false);
    expect(modifierConfigSchema.safeParse({ revision: 0, modifiers: large.slice(0, 1) }).success).toBe(true);
  });
});
