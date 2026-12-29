import { expect, test } from 'vitest';

import { createModifierSession, ModifierRuntimeError } from '../../src/modifiers/index.ts';
import { compact, replace } from '../../src/modifiers/text.ts';
import type { Modifier } from '@floway-dev/gateway-contracts';

const mask: Modifier = {
  id: 'mask', name: 'Email', stage: 'input', enabled: true,
  expression: 'ctx.mask(text, params.pattern, "MAIL")',
  params: { pattern: '[a-z]+@example[.]com' },
};
const restore: Modifier = {
  id: 'restore', name: 'Restore', stage: 'output', enabled: true,
  expression: 'model == "demo" ? ctx.restore(text) : text',
  params: {},
};
const session = () => createModifierSession([mask, restore], { model: 'demo', protocol: 'openaiResponses', stream: true });

test('UTF-16 offsets do not break Unicode prefixes and count-based compaction retains whole code points', () => {
  expect(replace('🌐中文:a@example.com!', mask.params.pattern, '$0')).toBe('🌐中文:$0!');
  expect(compact('🌐中文🌐', 3n)).toBe('🌐…🌐');
  expect(compact('🌐中文🌐', 4n)).toBe('🌐中文🌐');
  expect(compact('🌐中文🌐', 1n)).toBe('…');
  expect(compact('🌐中文🌐', 2n)).toBe('🌐…');
  expect(compact('abc\uD800', 3n)).toBe('a…\uD800');
});

test('reversible edits deduplicate within a turn but never restore tokens from another turn', () => {
  const a = session();
  const b = session();
  const first = a.input('a@example.com', 'user');
  const second = a.input('b@example.com', 'user');
  expect(first).not.toBe('a@example.com');
  expect(first).not.toBe(second);
  expect(first).not.toBe(b.input('a@example.com', 'user'));
  expect(a.input('a@example.com', 'user')).toBe(first);
  expect(a.output(first + second)).toBe('a@example.comb@example.com');
  expect(b.output(first)).toBe(first);
  expect(a.output('<MAIL_UNKNOWN>')).toBe('<MAIL_UNKNOWN>');
});

test('every token boundary can split across frames, keeping independent suffixes per item', () => {
  const turn = session();
  const token = turn.input('a@example.com', 'user');
  for (let cut = 1; cut < token.length; cut++) {
    const a = turn.createOutput();
    const b = turn.createOutput();
    expect(a.push(`你好${token.slice(0, cut)}`, false)).toBe('你好');
    expect(b.push(token.slice(cut), true)).toBe(token.slice(cut));
    expect(a.push(`${token.slice(cut)}!`, false)).toBe('a@example.com!');
    expect(a.push('', true)).toBe('');
  }
  const partial = turn.createOutput();
  expect(partial.push(token.slice(0, 8), false)).toBe('');
  expect(partial.push('', true)).toBe(token.slice(0, 8));
  expect(turn.createOutput().push('plain <unknown', false)).toBe('plain <unknown');
});

test('invalid zero-width matches never forward unprocessed text', () => {
  const turn = createModifierSession([{ ...mask, params: { pattern: '\\b' } }], {
    model: 'demo', protocol: 'openaiResponses', stream: false,
  });
  expect(() => turn.input('foo', 'user')).toThrow(ModifierRuntimeError);
});
