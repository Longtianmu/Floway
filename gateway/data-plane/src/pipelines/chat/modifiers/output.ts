import type { ModifierOutput, ModifierSession } from '@floway-dev/gateway-runtime';
import { readSafeJsonInteger, requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import {
  isGeminiGenerateContentTerminalEvent,
  isGeminiGenerateContentTerminalFinishReason,
  type GeminiGenerateContentPart,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIChatCompletionsErrorEvent,
  isOpenAIChatCompletionsTerminalFinishReason,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolStreamEvent } from '@floway-dev/upstream';

type Operation = 'openaiResponses' | 'openaiChatCompletions' | 'anthropicMessages' | 'geminiGenerateContent';
type Transform<Op extends Operation> = (event: ProtocolStreamEvent<Op>) => readonly ProtocolStreamEvent<Op>[];

const transformList = <T>(items: T[], map: (item: T) => T): T[] => {
  let result: T[] | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = map(items[i]);
    if (item !== items[i]) (result ??= items.slice())[i] = item;
  }
  return result ?? items;
};

// An item may end with only a prefix of a known placeholder. A normal
// terminal must flush that literal tail, while a failed turn discards it.
const outputSlots = (session: ModifierSession) => {
  const slots = new Map<number, ModifierOutput>();
  return {
    push(index: number, text: string): string {
      let slot = slots.get(index);
      if (!slot) {
        slot = session.createOutput();
        slots.set(index, slot);
      }
      return slot.push(text, false);
    },
    end(index: number): string {
      const slot = slots.get(index);
      slots.delete(index);
      return slot?.push('', true) ?? '';
    },
    keys: () => slots.keys(),
    clear: () => slots.clear(),
  };
};

const createChatTransform = (session: ModifierSession): Transform<'openaiChatCompletions'> => {
  const slots = outputSlots(session);
  const hidden = new Set<number>();
  return event => {
    if (isOpenAIChatCompletionsErrorEvent(event)) {
      slots.clear();
      hidden.clear();
      return [event];
    }
    if (!Array.isArray(event.choices)) return [event];
    const flush: OpenAIChatCompletionsStreamEvent['choices'] = [];
    const choices = transformList(event.choices, choice => {
      const index = requireNonNegativeSafeJsonInteger(choice.index, 'Chat Completions choice index');
      const role = choice.delta?.role;
      if (role === 'assistant') hidden.delete(index);
      else if (role !== undefined) {
        hidden.add(index);
        const tail = slots.end(index);
        if (tail) flush.push({ index: choice.index, delta: { content: tail }, finish_reason: null });
      }
      const original = choice.delta?.content;
      const content = typeof original === 'string' && !hidden.has(index) ? slots.push(index, original) : original;
      if (isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason)) {
        const tail = slots.end(index);
        hidden.delete(index);
        if (tail) {
          if (typeof content === 'string') return { ...choice, delta: { ...choice.delta, content: content + tail } };
          flush.push({ index: choice.index, delta: { content: tail }, finish_reason: null });
        }
      }
      return content === original || content === undefined ? choice : { ...choice, delta: { ...choice.delta, content } };
    });
    const next = choices === event.choices ? event : { ...event, choices };
    return flush.length ? [
      { id: event.id, object: event.object, created: event.created, model: event.model, choices: flush },
      next,
    ] : [next];
  };
};

const createAnthropicTransform = (session: ModifierSession): Transform<'anthropicMessages'> => {
  const slots = outputSlots(session);
  return event => {
    switch (event.type) {
    case 'content_block_start': {
      if (event.content_block.type !== 'text') break;
      const index = requireNonNegativeSafeJsonInteger(event.index, 'Anthropic Messages content block index');
      const text = slots.push(index, event.content_block.text);
      if (text !== event.content_block.text) return [{ ...event, content_block: { ...event.content_block, text } }];
      break;
    }
    case 'content_block_delta': {
      if (event.delta.type !== 'text_delta') break;
      const index = requireNonNegativeSafeJsonInteger(event.index, 'Anthropic Messages content block index');
      const text = slots.push(index, event.delta.text);
      if (text !== event.delta.text) return [{ ...event, delta: { ...event.delta, text } }];
      break;
    }
    case 'content_block_stop':
    case 'message_stop': {
      const indices = event.type === 'content_block_stop'
        ? [requireNonNegativeSafeJsonInteger(event.index, 'Anthropic Messages content block index')]
        : slots.keys();
      const result: ProtocolStreamEvent<'anthropicMessages'>[] = [];
      for (const index of indices) {
        const text = slots.end(index);
        if (text) result.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
      }
      return [...result, event];
    }
    case 'error': slots.clear();
    }
    return [event];
  };
};

const createGeminiTransform = (session: ModifierSession): Transform<'geminiGenerateContent'> => {
  const slots = outputSlots(session);
  return event => {
    if (isGeminiGenerateContentTerminalEvent(event)) {
      slots.clear();
      return [event];
    }
    if (!('candidates' in event) || !event.candidates) return [event];
    const candidates = transformList(event.candidates, candidate => {
      const index = candidate.index === undefined ? 0 : requireNonNegativeSafeJsonInteger(candidate.index, 'Gemini candidate index');
      const parts: GeminiGenerateContentPart[] = [];
      let changed = false;
      // Gemini has no stable content index across chunks. As in the protocol
      // accumulator, only adjacent visible text can continue a text segment.
      const finish = (): void => {
        const text = slots.end(index);
        if (text) {
          parts.push({ text });
          changed = true;
        }
      };
      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text !== 'string' || part.thought === true || (candidate.content?.role ?? 'model') !== 'model') {
          finish();
          parts.push(part);
          continue;
        }
        const text = slots.push(index, part.text);
        if (text === part.text) parts.push(part);
        else {
          parts.push({ ...part, text });
          changed = true;
        }
      }
      if (isGeminiGenerateContentTerminalFinishReason(candidate.finishReason)) finish();
      return changed ? { ...candidate, content: { ...candidate.content, parts } } : candidate;
    });
    return [candidates === event.candidates ? event : { ...event, candidates }];
  };
};

type TextDelta = Extract<OpenAIResponsesStreamEventEx, { type: 'response.output_text.delta' }>;

const createResponsesTransform = (session: ModifierSession): Transform<'openaiResponses'> => {
  const items = new Map<string, { outputIndex: number; parts: ReturnType<typeof outputSlots> }>();
  let shift = 0;
  const itemText = (item: OpenAIResponsesOutputItemEx): OpenAIResponsesOutputItemEx => {
    if (item.type !== 'message' || item.role !== 'assistant') return item;
    const content = transformList(item.content, part => {
      if (part.type !== 'output_text') return part;
      const text = session.output(part.text);
      return text === part.text ? part : { ...part, text };
    });
    return content === item.content ? item : { ...item, content };
  };
  const append = (event: Pick<TextDelta, 'item_id' | 'output_index' | 'content_index'>, text: string): string => {
    const outputIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
    const contentIndex = requireNonNegativeSafeJsonInteger(event.content_index, 'OpenAI Responses content_index');
    const current = items.get(event.item_id);
    if (current && current.outputIndex !== outputIndex) throw new Error('OpenAI Responses item changed its output_index');
    const item = current ?? { outputIndex, parts: outputSlots(session) };
    items.set(event.item_id, item);
    return item.parts.push(contentIndex, text);
  };
  return event => {
    const extra: TextDelta[] = [];
    const sequence = readSafeJsonInteger(event.sequence_number);
    const finish = (itemId: string, contentIndex?: number): void => {
      const item = items.get(itemId);
      if (!item) return;
      for (const index of contentIndex === undefined ? item.parts.keys() : [contentIndex]) {
        const delta = item.parts.end(index);
        if (!delta) continue;
        extra.push({
          type: 'response.output_text.delta',
          item_id: itemId, output_index: item.outputIndex, content_index: index,
          delta,
          ...(sequence === undefined ? {} : { sequence_number: sequence + shift }),
        });
        shift++;
      }
      if (contentIndex === undefined) items.delete(itemId);
    };
    let next = event;
    switch (event.type) {
    case 'response.output_text.delta': {
      const delta = append(event, event.delta);
      if (delta !== event.delta) next = { ...event, delta };
      break;
    }
    case 'response.output_text.done': {
      finish(event.item_id, requireNonNegativeSafeJsonInteger(event.content_index, 'OpenAI Responses content_index'));
      const text = session.output(event.text);
      if (text !== event.text) next = { ...event, text };
      break;
    }
    case 'response.content_part.added':
    case 'response.content_part.done': {
      if (event.part.type !== 'output_text') break;
      if (event.type === 'response.content_part.done') {
        finish(event.item_id, requireNonNegativeSafeJsonInteger(event.content_index, 'OpenAI Responses content_index'));
      }
      const text = event.type === 'response.content_part.added'
        ? append(event, event.part.text)
        : session.output(event.part.text);
      if (text !== event.part.text) next = { ...event, part: { ...event.part, text } };
      break;
    }
    case 'response.output_item.added':
    case 'response.output_item.done': {
      if (event.type === 'response.output_item.done' && event.item.id) finish(event.item.id);
      const item = itemText(event.item);
      if (item !== event.item) next = { ...event, item };
      break;
    }
    case 'response.output_item.interrupted': items.delete(event.item_id); break;
    case 'response.queued':
    case 'response.created':
    case 'response.in_progress':
    case 'response.completed':
    case 'response.incomplete': {
      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        for (const id of items.keys()) finish(id);
      }
      if (!Array.isArray(event.response.output)) break;
      const output = transformList(event.response.output, itemText);
      if (output !== event.response.output) next = { ...event, response: { ...event.response, output } };
      break;
    }
    case 'response.failed':
    case 'error': items.clear(); break;
    }
    // Extra deltas precede the event whose original sequence they take.
    if (shift && sequence !== undefined) next = { ...next, sequence_number: sequence + shift };
    return [...extra, next];
  };
};

const factories: { [Op in Operation]: (session: ModifierSession) => Transform<Op> } = {
  openaiResponses: createResponsesTransform,
  openaiChatCompletions: createChatTransform,
  anthropicMessages: createAnthropicTransform,
  geminiGenerateContent: createGeminiTransform,
};

// Transform only the client-facing copy. Retained snapshots, tool inputs,
// reasoning, usage and provider metadata must keep their upstream values.
export const createModifierOutputTransform = <Op extends Operation>(op: Op, session: ModifierSession): Transform<Op> =>
  session.hasOutput ? factories[op](session) : event => [event];
