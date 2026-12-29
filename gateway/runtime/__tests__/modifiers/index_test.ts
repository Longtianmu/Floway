import { expect, test, vi } from 'vitest';

import {
  createModifierSession,
  ModifierLimitError,
  ModifierRuntimeError,
  ModifierValidationError,
  previewModifiers,
  validateModifiers,
} from '../../src/modifiers/index.ts';
import {
  MODIFIER_TEMPLATES,
  MODIFIER_TEXT_LIMIT,
  type Modifier,
  type ModifierTemplateId,
} from '@floway-dev/gateway-contracts';

const meta = { model: 'test', protocol: 'openaiResponses', stream: true };
const example = (id: ModifierTemplateId, params: Record<string, string> = {}): Modifier => {
  const template = MODIFIER_TEMPLATES.find(item => item.id === id)!;
  return { ...template, name: id, enabled: true, params: { ...template.params, ...params } };
};

test('a turn applies enabled modifiers in stage order, including edited rules unrelated to a template ID', async () => {
  const rules: Modifier[] = [
    example('restore'),
    example('limit', { limit: '6' }),
    { ...example('keyword'), enabled: false },
    { ...example('redact'), id: 'arbitrary', expression: 'role == "user" ? text.trim() : text' },
    example('compact', { limit: '6' }),
  ];
  const session = createModifierSession(rules, meta);
  expect([session.hasInput, session.hasRequest, session.hasOutput]).toEqual([true, true, true]);
  expect(session.input('   hello ', 'user')).toBe('hello');
  expect(session.input('   hello ', 'system')).toBe('   …o ');
  expect(session.input('A🌐BCDE🌐F', 'user')).toBe('A🌐B…🌐F');
  expect(await session.request('A🌐B…🌐F')).toEqual({ action: 'pass' });
  expect(await session.request('A🌐B…🌐F!')).toEqual({ action: 'reject', message: rules[1].params.message });
  expect(session.output('content')).toBe('content');
});

test('empty modifier lists and disabled scripts bypass the engine', async () => {
  const session = createModifierSession([{ ...example('mask'), enabled: false }], meta);
  expect([session.hasInput, session.hasRequest, session.hasOutput]).toEqual([false, false, false]);
  expect(session.input('secret@example.invalid', 'user')).toBe('secret@example.invalid');
  expect(await session.request('unchanged')).toEqual({ action: 'pass' });
  expect(session.output('reply')).toBe('reply');
});

test('an invalid stored program fails closed with a safe runtime error and its original validation cause', async () => {
  const rule = { ...example('mask'), expression: '"private literal" + unknown' };
  expect(() => createModifierSession([rule], meta)).toThrow(expect.objectContaining({
    name: 'ModifierRuntimeError',
    modifierId: rule.id,
    message: 'Modifier evaluation failed',
    cause: expect.any(ModifierValidationError),
  }));
  await expect(previewModifiers({ text: 'input', modifiers: [rule], model: 'test', decision: false }))
    .rejects.toBeInstanceOf(ModifierValidationError);
});

test('a single turn bounds the sum of the final edited fields, including history and separators', () => {
  const expand = example('redact', { pattern: 'a', replacement: 'x'.repeat(1024) });
  const part = 'a'.repeat(1024);
  const session = createModifierSession([expand], meta);
  expect(session.input(part, 'user')).toHaveLength(MODIFIER_TEXT_LIMIT / 2);
  expect(() => session.input(part, 'assistant')).toThrow(ModifierLimitError);

  const compacted = createModifierSession([expand, example('compact', { limit: '3' })], meta);
  expect(compacted.input(part, 'user')).toBe('x…x');
  expect(compacted.input(part, 'assistant')).toBe('x…x');
  const unchanged = createModifierSession([{ ...example('redact'), expression: 'text' }], meta);
  expect(unchanged.input('a'.repeat(MODIFIER_TEXT_LIMIT - 1), 'user')).toHaveLength(MODIFIER_TEXT_LIMIT - 1);
  expect(unchanged.input('', 'tool')).toBe('');
  expect(() => unchanged.input('', 'system')).toThrow(ModifierLimitError);
});

test('keyword rejection stops later checks, and Decision receives the configured model, sanitized text and question', async () => {
  const session = createModifierSession([
    example('redact'), example('keyword', { message: 'keyword' }),
    example('decision', { model: 'review', message: 'risk', question: 'Reject?' }),
  ], meta);
  const decide = vi.fn(async () => true);
  expect(await session.request('CONFIDENTIAL')).toEqual({ action: 'reject', message: 'keyword' });
  expect(decide).not.toHaveBeenCalled();
  const input = session.input('Contact hello@example.invalid', 'user');
  expect(await session.request(input, decide)).toEqual({ action: 'reject', message: 'risk' });
  expect(decide).toHaveBeenCalledExactlyOnceWith('review', 'Contact [EMAIL]', 'Reject?');
  expect(await session.request(input, async () => false)).toEqual({ action: 'pass' });
});

test('no model service, failed model calls and invalid verdicts are errors, never a clean review', async () => {
  const rule = example('decision', { model: 'review' });
  const session = createModifierSession([rule], meta);
  await expect(session.request('secret')).rejects.toBeInstanceOf(ModifierRuntimeError);
  const error = new Error('failed service');
  const failed = session.request('secret', async () => { throw error; });
  await expect(failed).rejects.toMatchObject({ modifierId: 'decision', cause: error });
  await expect(failed).rejects.not.toThrow('secret');
  await expect(session.request('secret', async () => undefined as unknown as boolean)).rejects.toBeInstanceOf(ModifierRuntimeError);
});

test('a skipped branch avoids model calls and logical operands cannot swallow a failed review', async () => {
  const review = 'ctx.decision("review", text, "Check?")';
  const guard = (expression: string) => createModifierSession([{ ...example('decision'), expression }], meta);
  const error = new Error('Decision unavailable');
  const decide = vi.fn(async () => { throw error; });
  const conditional = guard(`["a", "b"].exists(word, text.contains(word)) && ${review} ? "block" : ""`);
  expect(await conditional.request('xyz', decide)).toEqual({ action: 'pass' });
  expect(decide).not.toHaveBeenCalled();
  await expect(conditional.request('abc', decide)).rejects.toMatchObject({ cause: error });
  await expect(guard(`${review} || true ? "" : "blocked"`).request('abc', decide)).rejects.toMatchObject({ cause: error });
  expect(decide).toHaveBeenCalledTimes(2);
});

test('cached expressions keep parameters and concurrent asynchronous model calls independent', async () => {
  const decisions = [true, false, true, false];
  const calls = decisions.map(async (reject, i) => {
    const session = createModifierSession([example('decision', { model: 'review', message: 'blocked' })], meta);
    await Promise.resolve();
    return await session.request(String(i), async (_model, text) => {
      await Promise.resolve();
      expect(text).toBe(String(i));
      return reject;
    });
  });
  expect(await Promise.all(calls)).toEqual(decisions.map(flag => flag
    ? { action: 'reject', message: 'blocked' }
    : { action: 'pass' }));
});

test('a preview traces real transformations and the mock verdict with no external model calls', async () => {
  const draft = {
    text: 'a@example.com', model: 'test', decision: false,
    modifiers: [example('restore'), example('decision', { model: 'review', message: 'risk' }), example('mask')],
  };
  const pass = await previewModifiers(draft);
  expect(pass.input).toMatch(/^<EMAIL_[a-f0-9]{24}_1>$/);
  expect(pass.output).toBe(draft.text);
  expect(pass.steps).toEqual([
    { id: 'mask', stage: 'input', before: draft.text, after: pass.input, action: 'modify', message: '' },
    { id: 'decision', stage: 'request', before: pass.input, after: pass.input, action: 'pass', message: '' },
    { id: 'restore', stage: 'output', before: pass.input, after: draft.text, action: 'modify', message: '' },
  ]);
  const reject = await previewModifiers({ ...draft, decision: true });
  expect(reject).toMatchObject({ action: 'reject', message: 'risk', output: '' });
  expect(reject.steps.map(step => step.action)).toEqual(['modify', 'reject']);
});

test('a verified configuration limits oversize text, match amplification and excessive private mappings', async () => {
  const rules = [
    example('redact', { pattern: 'a', replacement: 'x' }),
    example('mask', { pattern: '[0-9]+' }),
    example('keyword'),
  ];
  validateModifiers(rules);
  const session = createModifierSession(rules, meta);
  const oversized = 'x'.repeat(MODIFIER_TEXT_LIMIT + 1);
  expect(() => session.input(oversized, 'user')).toThrow(ModifierLimitError);
  await expect(session.request(oversized)).rejects.toBeInstanceOf(ModifierLimitError);
  expect(() => session.input('a'.repeat(4097), 'user')).toThrow(ModifierLimitError);
  expect(() => session.input('8'.repeat(32_769), 'user')).toThrow(ModifierLimitError);
  const many = Array.from({ length: 513 }, (_, i) => i).join(' ');
  expect(() => session.input(many, 'user')).toThrow(ModifierLimitError);
});
