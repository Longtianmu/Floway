import { expect, test } from 'vitest';

import { createModifierSession, ModifierValidationError, validateModifiers } from '../../src/modifiers/index.ts';
import type { Modifier } from '@floway-dev/gateway-contracts';

const rule = (expression: string, partial: Partial<Modifier> = {}): Modifier => ({
  id: 'test', stage: 'input', name: 'Custom', enabled: true, params: {}, expression, ...partial,
});

test('the modifier language checks the syntax, allowed functions, return type and literal parameter values before publishing', () => {
  const bad = [
    rule('if ('),
    rule('size(text)'),
    rule('params.missing'),
    rule('params["missing"]'),
    rule('ctx.vault'),
    rule('text.matches("x") ? text : ""'),
    rule('text.split("x").join("y")'),
    rule('["x"].exists(i, ["y"].exists(j, text.contains(j))) ? "a" : text'),
    rule('compact(text, 0)'),
    rule('compact(text, int(params.limit))', { params: { limit: '9999999' } }),
    rule('size(text) > int(params.limit) ? "no" : ""', { stage: 'request', params: { limit: '5.5' } }),
    rule('replace(text, "[", "x")'),
    rule('replace(text, "a*", "x")'),
    rule('replace(text, text, "x")'),
    rule('ctx.mask(text, "x", "bad label")'),
    rule('ctx.decision("review",text,"judge") ? text : ""'),
    rule('ctx.restore(text)'),
    rule('ctx.decision("", text, "judge") ? "no" : ""', { stage: 'request' }),
    rule('ctx.decision("review", text, " ") ? "no" : ""', { stage: 'request' }),
    rule('ctx.decision("a", text, "q") || ctx.decision("b", text, "q") ? "no" : ""', { stage: 'request' }),
    rule('params.message', { stage: 'request', params: { message: '' } }),
    rule('text.contains(params.keyword) ? "reject" : ""', { stage: 'request', params: { keyword: '' } }),
    rule('text.contains("x") ? ctx.restore(text) : text', { stage: 'output' }),
    rule('ctx.restore("wrong")', { stage: 'output' }),
    rule('text + "!"', { stage: 'output' }),
  ];
  for (const candidate of bad) {
    expect(() => validateModifiers([candidate]), candidate.expression).toThrow(ModifierValidationError);
    expect(() => validateModifiers([{ ...candidate, enabled: false }]), candidate.expression).toThrow(ModifierValidationError);
  }
});

test('validation identifies the bad modifier without echoing source, parameters or identifiers', () => {
  const secret = 'private_example';
  const examples = [
    rule('text +\n private_example', { id: secret }),
    rule('text +\n @"private_example"'),
    rule('params.private_example'),
    rule('replace(text, params.pattern, "")', { params: { pattern: '[private_example' } }),
    rule('private_example(text)'),
  ];
  for (const example of examples) {
    let failure: unknown;
    try {
      validateModifiers([example]);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ModifierValidationError);
    expect(failure).toMatchObject({ modifierId: example.id, cause: expect.any(Error) });
    expect(String(failure)).not.toContain(secret);
  }
  expect(() => validateModifiers([examples[0]])).toThrow(/line 2, column 2/);
});

test('literal keyword sets and request metadata can condition a modifier', async () => {
  const session = createModifierSession([
    rule('protocol == "openaiResponses" && model.startsWith("demo") && stream ? text.upperAscii() : text'),
    rule('["A", "B"].exists(word, text.contains(word)) ? params.reason : ""', {
      stage: 'request', id: 'check', params: { reason: 'stop' },
    }),
  ], { model: 'demo-1', protocol: 'openaiResponses', stream: true });
  expect(session.input('abc', 'system')).toBe('ABC');
  expect(await session.request('XAZ')).toEqual({ action: 'reject', message: 'stop' });
  expect(await session.request('XYZ')).toEqual({ action: 'pass' });
});
