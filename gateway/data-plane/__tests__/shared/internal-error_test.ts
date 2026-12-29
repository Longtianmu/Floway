import { expect, test } from 'vitest';

import { toInternalDebugError } from '../../src/shared/internal-error.ts';
import { ModifierRuntimeError, ModifierValidationError } from '@floway-dev/gateway-runtime/modifiers';

test('keeps the internal policy error chain without disclosing an operand or expression at a client boundary', () => {
  const detail = new Error('private expression input');
  const invalid = new ModifierValidationError('q', 'Invalid CEL syntax', { cause: detail });
  const failure = new ModifierRuntimeError('q', { cause: invalid });
  for (const error of [invalid, failure, new Error('stream failed', { cause: failure })]) {
    const envelope = toInternalDebugError(error);
    expect(envelope.stack).toContain(error.message);
    expect(JSON.stringify(envelope)).not.toContain(detail.message);
  }
  expect(failure.cause).toBe(invalid);
  expect(invalid.cause).toBe(detail);
});

test('ordinary debug errors keep their original cause details', () => {
  const error = new Error('network error', { cause: new TypeError('bad transport') });
  expect(toInternalDebugError(error)).toMatchObject({
    name: 'Error',
    message: 'network error',
    cause: { name: 'TypeError', message: 'bad transport' },
  });
});
