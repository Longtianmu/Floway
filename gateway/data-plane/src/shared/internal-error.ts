import { ModifierRuntimeError, ModifierValidationError } from '@floway-dev/gateway-runtime/modifiers';

// Structured debug envelope serialized at gateway HTTP and WebSocket edges when
// a stage or stream panics.
export interface InternalDebugError {
  type: 'internal_error';
  name: string;
  message: string;
  stack?: string;
  cause?: unknown;
}

export const internalDebugErrorFields = ({ name, stack, cause }: InternalDebugError): Pick<InternalDebugError, 'name' | 'stack' | 'cause'> => ({
  name,
  ...(stack === undefined ? {} : { stack }),
  cause,
});

// Preserve the host error and its stack. The nested exception from an evaluator
// can include expressions or raw request operands, even when it is wrapped by a
// separate stream error. Keep that diagnostic on the original exception only.
const serializeCause = (error: Error): unknown => {
  if (error instanceof ModifierRuntimeError || error instanceof ModifierValidationError) return undefined;
  const { cause } = error;
  if (!(cause instanceof Error)) return cause;

  return {
    name: cause.name,
    message: cause.message,
    stack: cause.stack,
    cause: serializeCause(cause),
  };
};

export const toInternalDebugError = (error: unknown): InternalDebugError => {
  const known = error instanceof Error ? error : new Error(String(error));

  return {
    type: 'internal_error',
    name: known.name,
    message: known.message,
    ...(known.stack === undefined ? {} : { stack: known.stack }),
    cause: serializeCause(known),
  };
};
