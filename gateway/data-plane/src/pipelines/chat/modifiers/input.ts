import { encodeBase64UrlJson } from '../common/lib/base64url-json.ts';
import { readShimCompactionItems } from '../openai-responses/lib/compact.ts';
import type { ModifierInputProtocol } from './errors.ts';
import { MODIFIER_TEXT_LIMIT } from '@floway-dev/gateway-contracts';
import { ModifierLimitError, type ModifierSession } from '@floway-dev/gateway-runtime/modifiers';
import {
  isJsonObject,
  isLazyText,
  isTextValue,
  parseJSONWithRawNumbers,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';
import type { ProtocolOpMap } from '@floway-dev/upstream';

type Visit = (value: unknown) => Promise<unknown>;
type Fields = Record<string, Visit>;

// Preserve the original payload and every unchanged branch. In particular,
// media, opaque signatures, tool names, IDs and raw numbers never enter CEL.
const fields = async (value: unknown, handlers: Fields): Promise<unknown> => {
  if (!isJsonObject(value)) return value;
  let copy: Record<string, unknown> | undefined;
  for (const [key, visit] of Object.entries(handlers)) {
    if (!Object.hasOwn(value, key)) continue;
    const next = await visit(value[key]);
    if (next !== value[key]) (copy ??= { ...value })[key] = next;
  }
  return copy ?? value;
};

const each = (visit: Visit): Visit => async value => {
  if (!Array.isArray(value)) return value;
  let copy: unknown[] | undefined;
  for (let i = 0; i < value.length; i++) {
    const next = await visit(value[i]);
    if (next !== value[i]) (copy ??= value.slice())[i] = next;
  }
  return copy ?? value;
};

type Role = 'user' | 'assistant' | 'system' | 'developer' | 'tool';
const roleOf = (value: unknown, fallback: Role): Role => {
  switch (value) {
  case 'model': return 'assistant';
  case 'function': return 'tool';
  case 'user': case 'assistant': case 'system': case 'developer': case 'tool': return value;
  default: return fallback;
  }
};

export type ModifierPayload<Op extends ModifierInputProtocol> = ProtocolOpMap[Op]['request']['payload'];

// Use exactly the same text projection for edits and review. A review reads the
// edited conversation, including hydrated history, once per logical request.
class Conversation {
  private remaining = MODIFIER_TEXT_LIMIT;
  private readonly pieces: string[] = [];

  constructor(private readonly files: LazyTextBlobStore, private readonly editor?: ModifierSession) {}

  joined(): string {
    return this.pieces.join('\n');
  }

  private readonly text = (role: Role): Visit => async value => {
    if (!isTextValue(value)) return value;
    if (isLazyText(value)) {
      // UTF-8 requires at most three bytes per UTF-16 code unit. Check the
      // lower bound before reading a large stored text part into memory.
      let bytes = 0;
      for (const chunk of value.chunks) {
        bytes += chunk.kind === 'inline' ? chunk.text.length : chunk.blob.textByteLength;
        if (bytes > this.remaining * 3) throw new ModifierLimitError('input');
      }
    }
    const text = typeof value === 'string' ? value : await unspillLazyText(value, this.files);
    this.remaining -= text.length + (this.pieces.length ? 1 : 0);
    if (this.remaining < 0) throw new ModifierLimitError('input');
    if (this.editor) {
      const next = this.editor.input(text, role);
      return next === text ? value : next;
    }
    this.pieces.push(text);
    return value;
  };

  // Object-valued tool arguments and results may themselves contain lists or
  // objects. Visit only string values, never change their schema or keys.
  private readonly toolValue = (depth: number): Visit => async value => {
    if (depth > 64) throw new ModifierLimitError('input');
    if (isTextValue(value)) return await this.text('tool')(value);
    if (Array.isArray(value)) return await each(this.toolValue(depth + 1))(value);
    if (!isJsonObject(value)) return value;
    const nested = this.toolValue(depth + 1);
    return await fields(value, Object.fromEntries(Object.keys(value).map(key => [key, nested])));
  };

  private readonly args: Visit = async value => {
    if (typeof value !== 'string') return await this.toolValue(0)(value);
    let obj: unknown;
    try {
      obj = parseJSONWithRawNumbers(value);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return await this.text('tool')(value);
    }
    const next = await this.toolValue(0)(obj);
    return next === obj ? value : JSON.stringify(next);
  };

  private readonly content = (role: Role, depth = 0): Visit => async value => {
    if (depth > 32) throw new ModifierLimitError('input');
    if (isTextValue(value)) return await this.text(role)(value);
    return await each(async part => {
      if (isTextValue(part)) return await this.text(role)(part);
      if (!isJsonObject(part)) return part;
      switch (part.type) {
      case 'text': case 'input_text': case 'output_text':
        return await fields(part, { text: this.text(role) });
      case 'refusal': return await fields(part, { refusal: this.text(role) });
      case 'tool_use': case 'server_tool_use':
        return await fields(part, { input: this.toolValue(0) });
      case 'tool_result':
        return await fields(part, { content: this.content('tool', depth + 1) });
      case 'document':
        return await fields(part, {
          source: async source => {
            if (!isJsonObject(source)) return source;
            if (source.type === 'text') return await fields(source, { data: this.text(role) });
            if (source.type === 'content') return await fields(source, { content: this.content(role, depth + 1) });
            return source;
          },
        });
      default: return part;
      }
    })(value);
  };

  private readonly message: Visit = async value => {
    if (!isJsonObject(value)) return value;
    const role = roleOf(value.role, 'user');
    const call: Visit = async fn => await fields(fn, { arguments: this.args });
    return await fields(value, {
      content: this.content(role),
      refusal: this.text(role),
      function_call: call,
      tool_calls: each(async item => await fields(item, {
        function: call,
        custom: async custom => await fields(custom, { input: this.text('tool') }),
      })),
    });
  };

  readonly item: Visit = async value => {
    if (!isJsonObject(value)) return value;
    // Dispatch expands exactly one level. Inspect that same level before
    // persistence and review, without changing the ID or wire container.
    if (value.type === 'compaction' || value.type === 'compaction_summary' || value.type === 'context_compaction') {
      const items = readShimCompactionItems(value.encrypted_content);
      if (items === null) return value;
      const edited = await each(this.visibleItem)(items);
      return edited === items ? value : { ...value, encrypted_content: encodeBase64UrlJson(edited) };
    }
    return await this.visibleItem(value);
  };

  private readonly visibleItem: Visit = async value => {
    if (!isJsonObject(value)) return value;
    const tool = this.text('tool');
    switch (value.type) {
    case 'message': return await this.message(value);
    case 'agent_message': return await fields(value, { content: this.content('assistant') });
    case 'function_call': case 'mcp_approval_request': case 'multi_agent_call':
      return await fields(value, { arguments: this.args });
    case 'mcp_call': return await fields(value, { arguments: this.args, output: tool, error: this.toolValue(0) });
    case 'mcp_approval_response': return await fields(value, { reason: tool });
    case 'custom_tool_call': return await fields(value, { input: tool });
    case 'function_call_output': case 'custom_tool_call_output': case 'multi_agent_call_output':
      return await fields(value, { output: this.content('tool') });
    case 'shell_call_output':
      return await fields(value, { output: each(async item => await fields(item, { stdout: tool, stderr: tool })) });
    case 'shell_call': case 'local_shell_call':
      return await fields(value, {
        action: async action => await fields(action, { commands: each(tool), command: each(tool), env: this.toolValue(0) }),
      });
    case 'local_shell_call_output': case 'apply_patch_call_output': return await fields(value, { output: tool });
    case 'apply_patch_call':
      return await fields(value, { operation: async operation => await fields(operation, { diff: tool }) });
    case 'file_search_call': return await fields(value, { results: each(async item => await fields(item, { text: tool })) });
    case 'code_interpreter_call':
      return await fields(value, { code: tool, outputs: each(async item => await fields(item, { logs: tool })) });
    case 'program_output': return await fields(value, { result: tool });
    default: return value;
    }
  };

  private readonly gemini = (fallback: Role): Visit => async value => {
    if (!isJsonObject(value)) return value;
    const role = roleOf(value.role, fallback);
    return await fields(value, {
      parts: each(async part => {
        if (!isJsonObject(part) || part.thought === true) return part;
        return await fields(part, {
          text: this.text(role),
          functionCall: async call => await fields(call, { args: this.toolValue(0) }),
          functionResponse: async result => await fields(result, { response: this.toolValue(0) }),
        });
      }),
    });
  };

  async visit(op: ModifierInputProtocol, payload: unknown): Promise<unknown> {
    switch (op) {
    case 'openaiChatCompletions':
      return await fields(payload, { messages: each(this.message) });
    case 'openaiResponses':
      return await fields(payload, {
        instructions: async value => Array.isArray(value) ? await each(this.message)(value) : await this.text('system')(value),
        input: each(this.item),
      });
    case 'anthropicMessages':
    case 'anthropicMessagesCountTokens':
      return await fields(payload, { system: this.content('system'), messages: each(this.message) });
    case 'geminiGenerateContent':
    case 'geminiGenerateContentCountTokens':
      return await fields(payload, { systemInstruction: this.gemini('system'), contents: each(this.gemini('user')) });
    }
  }
}

export const editModifierInput = async <Op extends ModifierInputProtocol>(
  op: Op, payload: ModifierPayload<Op>, files: LazyTextBlobStore, session: ModifierSession,
): Promise<ModifierPayload<Op>> => {
  if (!session.hasInput) return payload;
  return await new Conversation(files, session).visit(op, payload) as ModifierPayload<Op>;
};

export const collectModifierText = async <Op extends ModifierInputProtocol>(
  op: Op, payload: ModifierPayload<Op>, files: LazyTextBlobStore,
): Promise<string> => {
  const projection = new Conversation(files);
  await projection.visit(op, payload);
  return projection.joined();
};

// Older records can predate a rule change. Only reprocess items supplied by the
// store. Current inputs have already passed through the input stage once.
export const editReferencedItems = async (
  source: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  hydrated: CanonicalOpenAIResponsesInputItem<TextValue>[],
  files: LazyTextBlobStore,
  session: ModifierSession,
): Promise<CanonicalOpenAIResponsesInputItem<TextValue>[]> => {
  const editor = new Conversation(files, session);
  let next: typeof hydrated | undefined;
  for (const [index, item] of hydrated.entries()) {
    if (item === source[index]) continue;
    const edited = await editor.item(item);
    if (edited !== item) (next ??= hydrated.slice())[index] = edited as typeof item;
  }
  return next ?? hydrated;
};
