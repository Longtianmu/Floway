import { geminiRpcErrorPayload } from '../../common/lib/gemini-errors.ts';
import { ModifierDecisionError } from '../../decision/modifier.ts';
import { anthropicMessagesErrorBody } from '../anthropic-messages/lib/errors.ts';
import { ModifierLimitError, ModifierRuntimeError } from '@floway-dev/gateway-runtime/modifiers';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { ProtocolError } from '@floway-dev/upstream';

export type ModifierProtocol = 'openaiChatCompletions' | 'openaiResponses' | 'anthropicMessages' | 'geminiGenerateContent';
export type ModifierInputProtocol = ModifierProtocol | 'anthropicMessagesCountTokens' | 'geminiGenerateContentCountTokens';

interface ModifierFailure {
  readonly status: 403 | 413 | 500 | 502;
  readonly message: string;
}

// Exceptions from a policy or its review model may include an input, a CEL
// expression or an upstream error body. Only the public failure crosses the API.
export const modifierFailure = (cause: unknown): ModifierFailure => {
  if (cause instanceof ModifierLimitError) {
    return { status: 413, message: 'Request exceeds the modifier processing limit.' };
  }
  if (!(cause instanceof ModifierRuntimeError)) throw cause;
  if (cause.cause instanceof ModifierDecisionError) {
    return { status: 502, message: 'The configured Decision model could not review this request.' };
  }
  return { status: 500, message: 'The configured request modifier could not run.' };
};

export const modifierErrorBody = <Op extends ModifierInputProtocol>(
  op: Op,
  { status, message }: ModifierFailure,
): ProtocolError<Op> => {
  if (op === 'anthropicMessages' || op === 'anthropicMessagesCountTokens') {
    const type = status === 403 ? 'permission_error' : status === 413 ? 'request_too_large' : 'api_error';
    return anthropicMessagesErrorBody(type, message) as ProtocolError<Op>;
  }
  if (op === 'geminiGenerateContent' || op === 'geminiGenerateContentCountTokens') {
    return geminiRpcErrorPayload(status, message) as ProtocolError<Op>;
  }
  return openaiErrorBody(message, status >= 500 ? 'server_error' : 'invalid_request_error', {
    code: status === 403 ? 'modifier_rejected' : status === 413 ? 'modifier_limit' : 'modifier_failed',
  }) as ProtocolError<Op>;
};
