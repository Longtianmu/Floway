import assert from 'node:assert/strict';

import { MODIFIER_TEMPLATES, type Modifier, type ModifierTemplateId } from '@floway-dev/gateway-contracts';
import {
  createModifierSession,
  ModifierRuntimeError,
  ModifierValidationError,
  previewModifiers,
  validateModifiers,
} from '@floway-dev/gateway-runtime/modifiers';

const rule = (id: ModifierTemplateId, params: Record<string, string> = {}): Modifier => {
  const template = MODIFIER_TEMPLATES.find(entry => entry.id === id)!;
  return { ...template, name: id, enabled: true, params: { ...template.params, ...params } };
};

const meta = { model: 'demo', protocol: 'openaiResponses', stream: true };

export const masking = {
  test() {
    const input = '🌐 alice@example.invalid';
    const modifiers = [rule('mask'), rule('restore')];
    const first = createModifierSession(modifiers, meta);
    const masked = first.input(input, 'user');
    assert.match(masked, /^🌐 <EMAIL_[a-f0-9]{24}_1>$/);
    const stream = first.createOutput();
    assert.equal(stream.push(masked.slice(0, 10), false), '🌐 ');
    assert.equal(stream.push(masked.slice(10), true), 'alice@example.invalid');
    const next = createModifierSession(modifiers, meta);
    assert.notEqual(next.input(input, 'user'), masked);
    assert.equal(next.output(masked), masked);
    assert.throws(() => validateModifiers([rule('redact', { pattern: '[' })]), ModifierValidationError);
  },
};

export const review = {
  async test() {
    const modifiers = [rule('redact'), rule('decision', { model: 'review', message: 'unsafe' })];
    const actions = await Promise.all([false, true].map(async risk => {
      const session = createModifierSession(modifiers, meta);
      const input = session.input('alice@example.invalid', 'user');
      return await session.request(input, async (model, text) => {
        assert.equal(model, 'review');
        assert.equal(text, '[EMAIL]');
        await Promise.resolve();
        return risk;
      });
    }));
    assert.deepEqual(actions, [{ action: 'pass' }, { action: 'reject', message: 'unsafe' }]);
    await assert.rejects(createModifierSession(modifiers, meta).request('secret'), ModifierRuntimeError);
  },
};

export const preview = {
  async test() {
    const modifiers = [rule('compact', { limit: '3' }), rule('limit', { limit: '3' }), rule('keyword', { keyword: '🌐' })];
    const result = await previewModifiers({ text: '🌐abc🌐', model: 'demo', decision: false, modifiers });
    assert.equal(result.input, '🌐…🌐');
    assert.deepEqual(result.steps.map(step => step.action), ['modify', 'pass', 'reject']);
  },
};
