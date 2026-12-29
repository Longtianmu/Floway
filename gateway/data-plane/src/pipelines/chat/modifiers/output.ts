import { citationBudget, CitationOffsets } from './citations.ts';
import type { ModifierProtocol } from './errors.ts';
import type { ModifierOutput, ModifierSession } from '@floway-dev/gateway-runtime/modifiers';
import { readSafeJsonInteger, requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import {
  isGeminiGenerateContentTerminalEvent,
  isGeminiGenerateContentTerminalFinishReason,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentPart,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIChatCompletionsErrorEvent,
  isOpenAIChatCompletionsTerminalFinishReason,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAIResponsesAnnotation,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesOutputText,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolStreamEvent } from '@floway-dev/upstream';

type Transform<Op extends ModifierProtocol> = (event: ProtocolStreamEvent<Op>) => readonly ProtocolStreamEvent<Op>[];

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
const outputSlots = (
  session: ModifierSession,
  observer?: (index: number) => Parameters<ModifierSession['createOutput']>[0],
) => {
  const slots = new Map<number, ModifierOutput>();
  return {
    push(index: number, text: string): string {
      let slot = slots.get(index);
      if (!slot) {
        slot = session.createOutput(observer?.(index));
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

const openAISlots = (session: ModifierSession, budget: ReturnType<typeof citationBudget>) => {
  const citations = new Map<number, CitationOffsets>();
  const slots = outputSlots(session, index => {
    const offsets = new CitationOffsets('characters', budget);
    citations.set(index, offsets);
    return offsets.observe;
  });
  return { slots, citations };
};

const createChatTransform = (session: ModifierSession): Transform<'openaiChatCompletions'> => {
  const { slots, citations } = openAISlots(session, citationBudget());
  const hidden = new Set<number>();
  return event => {
    if (isOpenAIChatCompletionsErrorEvent(event)) {
      slots.clear();
      citations.clear();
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
        citations.delete(index);
        if (tail) flush.push({ index: choice.index, delta: { content: tail }, finish_reason: null });
      }
      const original = choice.delta?.content;
      let content = typeof original === 'string' && !hidden.has(index) ? slots.push(index, original) : original;
      const offsets = citations.get(index);
      if (isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason)) {
        const tail = slots.end(index);
        citations.delete(index);
        hidden.delete(index);
        if (tail) {
          if (typeof content === 'string') content += tail;
          else flush.push({ index: choice.index, delta: { content: tail }, finish_reason: null });
        }
      }
      const annotations = (choice.delta as OpenAIChatCompletionsAssistantDeltaEx | undefined)?.annotations;
      const mapped = offsets && Array.isArray(annotations) ? transformList(annotations, annotation => {
        if (annotation?.type !== 'url_citation') return annotation;
        const cite = annotation.url_citation;
        const range = cite && offsets.range(cite.start_index, cite.end_index);
        if (!range) return annotation;
        return { ...annotation, url_citation: { ...cite, start_index: range.start, end_index: range.end } };
      }) : annotations;
      if (content === original && mapped === annotations) return choice;
      return {
        ...choice,
        delta: {
          ...choice.delta,
          ...(content !== original ? { content } : {}),
          ...(mapped !== annotations ? { annotations: mapped } : {}),
        },
      };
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

// As in the Gemini translator, a missing or zero partIndex uses cumulative
// visible bytes. A nonzero partIndex addresses one logical text run.
// https://github.com/googleapis/python-genai/issues/961#issuecomment-3134170829
const geminiCitations = (budget: ReturnType<typeof citationBudget>) => {
  const all = new CitationOffsets('bytes', budget);
  const byPart = new Map<number, CitationOffsets>();
  let partIndex = -1;
  let kind: 'text' | 'thought' | 'other' | undefined;
  let local: CitationOffsets | undefined;
  return {
    next(part: 'text' | 'thought' | 'other') {
      if (part === kind && kind !== 'other') return;
      kind = part;
      partIndex++;
      local = part === 'text' && partIndex ? new CitationOffsets('bytes', budget) : undefined;
    },
    observe(pass: number, source: string, replacement?: string) {
      all.observe(pass, source, replacement);
      local?.observe(pass, source, replacement);
      if (replacement && local?.changed) byPart.set(partIndex, local);
    },
    apply(candidate: GeminiGenerateContentCandidate) {
      const sources = candidate.citationMetadata?.citationSources;
      const supports = candidate.groundingMetadata?.groundingSupports;
      if (sources) {
        const mapped = transformList(sources, source => {
          const range = all.range(source.startIndex ?? 0, source.endIndex);
          return range ? { ...source, ...(source.startIndex === undefined ? {} : { startIndex: range.start }), endIndex: range.end } : source;
        });
        if (mapped !== sources) candidate = { ...candidate, citationMetadata: { ...candidate.citationMetadata, citationSources: mapped } };
      }
      if (supports) {
        const mapped = transformList(supports, support => {
          const segment = support.segment;
          if (!segment) return support;
          const index = readSafeJsonInteger(segment.partIndex ?? 0);
          const offsets = index === 0 ? all : index === undefined ? undefined : byPart.get(index);
          const range = offsets?.range(segment.startIndex ?? 0, segment.endIndex);
          if (!range) return support;
          const start = segment.startIndex === undefined ? {} : { startIndex: range.start };
          return { ...support, segment: { ...segment, ...start, endIndex: range.end } };
        });
        if (mapped !== supports) candidate = { ...candidate, groundingMetadata: { ...candidate.groundingMetadata, groundingSupports: mapped } };
      }
      return candidate;
    },
  };
};

const createGeminiTransform = (session: ModifierSession): Transform<'geminiGenerateContent'> => {
  const budget = citationBudget();
  const citations = new Map<number, ReturnType<typeof geminiCitations>>();
  const slots = outputSlots(session, index => citations.get(index)?.observe);
  return event => {
    if (isGeminiGenerateContentTerminalEvent(event)) {
      slots.clear();
      citations.clear();
      return [event];
    }
    if (!('candidates' in event) || !event.candidates) return [event];
    const candidates = transformList(event.candidates, candidate => {
      const index = candidate.index === undefined ? 0 : requireNonNegativeSafeJsonInteger(candidate.index, 'Gemini candidate index');
      const offsets = citations.get(index) ?? geminiCitations(budget);
      citations.set(index, offsets);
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
          offsets.next(part.thought === true ? 'thought' : 'other');
          parts.push(part);
          continue;
        }
        if (part.text) offsets.next('text');
        const text = slots.push(index, part.text);
        if (text === part.text) parts.push(part);
        else {
          parts.push({ ...part, text });
          changed = true;
        }
      }
      if (isGeminiGenerateContentTerminalFinishReason(candidate.finishReason)) {
        finish();
        citations.delete(index);
      }
      return offsets.apply(changed ? { ...candidate, content: { ...candidate.content, parts } } : candidate);
    });
    return [candidates === event.candidates ? event : { ...event, candidates }];
  };
};

type TextDelta = Extract<OpenAIResponsesStreamEventEx, { type: 'response.output_text.delta' }>;

const mapAnnotation = (annotation: OpenAIResponsesAnnotation, offsets: CitationOffsets): OpenAIResponsesAnnotation => {
  if (annotation?.type !== 'url_citation' && annotation?.type !== 'container_file_citation') return annotation;
  const range = offsets.range(annotation.start_index, annotation.end_index);
  return range ? { ...annotation, start_index: range.start, end_index: range.end } : annotation;
};

const createResponsesTransform = (session: ModifierSession): Transform<'openaiResponses'> => {
  const budget = citationBudget();
  const startItem = (outputIndex: number) => ({ outputIndex, ...openAISlots(session, budget) });
  const items = new Map<string, ReturnType<typeof startItem>>();
  let shift = 0;
  const snapshot = (part: OpenAIResponsesOutputText): OpenAIResponsesOutputText => {
    const offsets = part.annotations?.length ? new CitationOffsets('characters', citationBudget()) : undefined;
    const text = session.output(part.text, offsets?.observe);
    if (text === part.text) return part;
    if (!offsets) return { ...part, text };
    return { ...part, text, annotations: transformList(part.annotations, a => mapAnnotation(a, offsets)) };
  };
  const itemText = (item: OpenAIResponsesOutputItemEx): OpenAIResponsesOutputItemEx => {
    if (item.type !== 'message' || item.role !== 'assistant') return item;
    const content = transformList(item.content, part => part.type === 'output_text' ? snapshot(part) : part);
    return content === item.content ? item : { ...item, content };
  };
  const append = (event: Pick<TextDelta, 'item_id' | 'output_index' | 'content_index'>, text: string): string => {
    const outputIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
    const contentIndex = requireNonNegativeSafeJsonInteger(event.content_index, 'OpenAI Responses content_index');
    const current = items.get(event.item_id);
    if (current && current.outputIndex !== outputIndex) throw new Error('OpenAI Responses item changed its output_index');
    const item = current ?? startItem(outputIndex);
    items.set(event.item_id, item);
    return item.slots.push(contentIndex, text);
  };
  return event => {
    const extra: TextDelta[] = [];
    const sequence = readSafeJsonInteger(event.sequence_number);
    const finish = (itemId: string, contentIndex?: number): void => {
      const item = items.get(itemId);
      if (!item) return;
      for (const index of contentIndex === undefined ? item.slots.keys() : [contentIndex]) {
        const delta = item.slots.end(index);
        // A late annotation needs only the bounded list of real edits.
        if (!item.citations.get(index)?.changed) item.citations.delete(index);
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
    case 'response.output_text.annotation.added': {
      const index = readSafeJsonInteger(event.content_index);
      const offsets = index === undefined ? undefined : items.get(event.item_id)?.citations.get(index);
      if (offsets && event.annotation) {
        const annotation = mapAnnotation(event.annotation, offsets);
        if (annotation !== event.annotation) next = { ...event, annotation };
      }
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
        const part = snapshot(event.part);
        if (part !== event.part) next = { ...event, part };
        break;
      }
      const text = append(event, event.part.text);
      if (text !== event.part.text) {
        const index = requireNonNegativeSafeJsonInteger(event.content_index, 'OpenAI Responses content_index');
        const offsets = items.get(event.item_id)?.citations.get(index);
        const annotations = offsets && event.part.annotations?.length
          ? transformList(event.part.annotations, a => mapAnnotation(a, offsets))
          : event.part.annotations;
        next = { ...event, part: { ...event.part, text, annotations } };
      }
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

const factories: { [Op in ModifierProtocol]: (session: ModifierSession) => Transform<Op> } = {
  openaiResponses: createResponsesTransform,
  openaiChatCompletions: createChatTransform,
  anthropicMessages: createAnthropicTransform,
  geminiGenerateContent: createGeminiTransform,
};

// Transform only the client-facing copy. Retained snapshots, tool inputs,
// reasoning, usage and provider metadata must keep their upstream values.
export const createModifierOutputTransform = <Op extends ModifierProtocol>(op: Op, session: ModifierSession): Transform<Op> =>
  session.hasOutput ? factories[op](session) : event => [event];
