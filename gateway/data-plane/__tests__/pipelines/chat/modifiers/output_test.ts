import { expect, test } from 'vitest';

import { createModifierOutputTransform } from '../../../../src/pipelines/chat/modifiers/output.ts';
import { MODIFIER_TEMPLATES } from '@floway-dev/gateway-contracts';
import { createModifierSession } from '@floway-dev/gateway-runtime';
import { rawJsonNumber } from '@floway-dev/json-shared';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { createGeminiGenerateContentEventAccumulator } from '@floway-dev/protocols/gemini-generate-content';
import { createOpenAIChatCompletionsEventAccumulator, type OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

const email = 'alice@example.com';
const turn = () => {
  const modifiers = MODIFIER_TEMPLATES
    .filter(item => item.id === 'mask' || item.id === 'restore')
    .map(item => ({ ...item, name: item.id, enabled: true }));
  const session = createModifierSession(modifiers, { model: 'demo', protocol: 'demo', stream: true });
  const token = session.input(email, 'user');
  expect(token).toMatch(/^<EMAIL_/);
  return { session, token, first: token.slice(0, 8), last: token.slice(8) };
};

const chunk = (choices: OpenAIChatCompletionsStreamEvent['choices']): OpenAIChatCompletionsStreamEvent => ({
  object: 'chat.completion.chunk', id: 'cmpl-x', model: 'demo', created: 1, choices,
});

test('Chat Completions restores only visible content, keeps choices disjoint and preserves tools, logprobs and metering', () => {
  const { session, token, first, last } = turn();
  const transform = createModifierOutputTransform('openaiChatCompletions', session);
  const start = chunk([
    { index: 0, delta: { role: 'assistant', content: first } },
    { index: 1, delta: { role: 'assistant', content: '2: ' } },
  ]);
  const finish = {
    ...chunk([
      { index: 1, delta: { content: last }, finish_reason: 'stop' },
      {
        index: rawJsonNumber('0.0'),
        delta: {
          content: last,
          refusal: token,
          tool_calls: [{ index: 0, function: { name: 'demo', arguments: token } }],
        },
        logprobs: null,
        finish_reason: 'tool_calls',
      },
    ]),
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
  };
  const output = [...transform(start), ...transform(finish)];
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  for (const event of output) accumulator.accept(event);
  expect(accumulator.result()).toMatchObject({
    choices: [
      { message: { content: email, refusal: token, tool_calls: [{ function: { arguments: token } }] } },
      { message: { content: `2: ${last}` } },
    ],
    usage: finish.usage,
  });
  expect(start.choices[0].delta.content).toBe(first);
  expect(finish.choices[1].delta.content).toBe(last);
  expect(output[1]).toMatchObject({ choices: [{}, { logprobs: null }] });
});

test('Chat Completions flushes literal suffixes before finish and never rewrites another role or errors', () => {
  const { session, token, first } = turn();
  const transform = createModifierOutputTransform('openaiChatCompletions', session);
  const tool = chunk([{ index: 0, delta: { role: 'tool', content: token } }]);
  const more = chunk([{ index: 0, delta: { content: token } }]);
  expect(transform(tool)[0]).toBe(tool);
  expect(transform(more)[0]).toBe(more);
  transform(chunk([{ index: 1, delta: { content: first } }]));
  const stop = chunk([{ index: 1, delta: {}, finish_reason: 'stop' }]);
  expect(transform(stop)).toEqual([chunk([{ index: 1, delta: { content: first }, finish_reason: null }]), stop]);
  const error = { error: token };
  expect(transform(error)[0]).toBe(error);
});

test('Anthropic restores partial text blocks across starts and deltas without modifying reasoning or tool inputs', () => {
  const { session, token, first, last } = turn();
  const transform = createModifierOutputTransform('anthropicMessages', session);
  const delta = (index: number, text: string): AnthropicMessagesStreamEventEx =>
    ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
  const start: AnthropicMessagesStreamEventEx = {
    type: 'content_block_start', index: 0, content_block: { type: 'text', text: first, citations: null },
  };
  expect(transform(start)).toMatchObject([{ content_block: { text: '' } }]);
  expect(transform(delta(1, last))).toEqual([delta(1, last)]);
  expect(transform(delta(0, last))).toEqual([delta(0, email)]);
  for (const event of [
    { type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: token } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: token } },
  ] as const) expect(transform(event)[0]).toBe(event);
  const stop: AnthropicMessagesStreamEventEx = { type: 'content_block_stop', index: 0 };
  transform(delta(0, first));
  expect(transform(stop)).toEqual([delta(0, first), stop]);
  transform(delta(1, first));
  expect(transform({ type: 'message_stop' })).toEqual([delta(1, first), { type: 'message_stop' }]);
  transform(delta(2, first));
  const failure = { type: 'error', error: { type: 'api_error', message: token } } as const;
  expect(transform(failure)[0]).toBe(failure);
  expect(transform({ type: 'message_stop' })).toEqual([{ type: 'message_stop' }]);
});

test('Gemini respects candidate indices, part boundaries, thought flags and terminal-only candidates', () => {
  const { session, token, first, last } = turn();
  const transform = createModifierOutputTransform('geminiGenerateContent', session);
  const accumulator = createGeminiGenerateContentEventAccumulator();
  const start = { candidates: [{ content: { parts: [{ text: first }] } }, { index: 1, content: { parts: [{ text: first }] } }] };
  const end = {
    candidates: [
      { index: 1, finishReason: 'STOP' },
      {
        index: 0,
        content: {
          parts: [
            { text: last },
            { text: token, thought: true },
            { functionCall: { name: 'f', args: { title: token } } },
            { text: token },
          ],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: { totalTokenCount: 42 },
  };
  for (const event of [...transform(start), ...transform(end)]) accumulator.accept(event);
  expect(accumulator.result()).toMatchObject({
    candidates: [
      {
        content: {
          parts: [
            { text: email },
            { text: token, thought: true },
            { functionCall: { name: 'f', args: { title: token } } },
            { text: email },
          ],
        },
      },
      { content: { parts: [{ text: first }] } },
    ],
    usageMetadata: { totalTokenCount: 42 },
  });
  expect(start.candidates[0].content.parts[0].text).toBe(first);
  expect(end.candidates[1].content?.parts[0].text).toBe(last);
});

const address = { output_index: 0, content_index: 0, item_id: 'm1' };
const response = (token: string): OpenAIResponsesResultEx => ({
  id: 'r', object: 'response', model: 'demo', status: 'completed', error: null, incomplete_details: null,
  output: [
    {
      id: 'm1',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [
        { type: 'output_text', text: token, annotations: [] },
        { type: 'refusal', refusal: token },
      ],
    },
    { id: 'f1', type: 'function_call', call_id: 'c1', name: 'f', arguments: token, status: 'completed' },
  ],
});

test('Responses restores deltas and full snapshots on client copies only, by item and content index', () => {
  const { session, token, first, last } = turn();
  const transform = createModifierOutputTransform('openaiResponses', session);
  const delta = { type: 'response.output_text.delta', ...address, delta: first } as const;
  expect(transform(delta)).toEqual([{ ...delta, delta: '' }]);
  const other = { ...delta, content_index: 1, delta: last };
  expect(transform(other)).toEqual([other]);
  const otherItem = { ...delta, output_index: 1, item_id: 'm2', delta: last };
  expect(transform(otherItem)).toEqual([otherItem]);
  expect(transform({ ...delta, delta: last })).toEqual([{ ...delta, delta: email }]);
  const complete = response(token);
  const original = structuredClone(complete);
  const item = complete.output[0];
  expect(transform({ type: 'response.output_text.done', ...address, text: token })).toMatchObject([{ text: email }]);
  expect(transform({ type: 'response.content_part.done', ...address, part: { type: 'output_text', text: token, annotations: [] } }))
    .toMatchObject([{ part: { text: email } }]);
  expect(transform({ type: 'response.output_item.done', output_index: 0, item })).toMatchObject([
    { item: { content: [{ text: email }, { refusal: token }] } },
  ]);
  const terminal = transform({ type: 'response.completed', response: complete });
  expect(terminal).toMatchObject([{
    response: {
      output: [
        { content: [{ text: email }, { refusal: token }] },
        { arguments: token },
      ],
    },
  }]);
  expect(complete).toEqual(original);
});

test('Responses inserts a literal tail before done, shifts later sequence numbers, and drops interrupted buffers', () => {
  const { session, token, first } = turn();
  const transform = createModifierOutputTransform('openaiResponses', session);
  const delta: OpenAIResponsesStreamEventEx = { type: 'response.output_text.delta', ...address, delta: first, sequence_number: 5 };
  transform(delta);
  const done: OpenAIResponsesStreamEventEx = { type: 'response.output_text.done', ...address, text: first, sequence_number: 6 };
  expect(transform(done)).toEqual([{ ...delta, sequence_number: 6 }, { ...done, sequence_number: 7 }]);
  expect(transform({ ...delta, sequence_number: 7 })).toEqual([{ ...delta, sequence_number: 8, delta: '' }]);
  transform({ type: 'response.output_item.interrupted', output_index: 0, item_id: 'm1', response_id: 'r', sequence_number: 8 });
  const terminal: OpenAIResponsesStreamEventEx = { type: 'response.incomplete', response: response(token), sequence_number: 9 };
  expect(transform(terminal)).toMatchObject([{ type: 'response.incomplete', sequence_number: 10 }]);
  const error: OpenAIResponsesStreamEventEx = { type: 'error', message: token, sequence_number: 10 };
  expect(transform(error)).toEqual([{ ...error, sequence_number: 11 }]);
});

test('Responses flushes missing part endings before completion and keeps error and reasoning payloads masked', () => {
  const { session, first, token } = turn();
  const transform = createModifierOutputTransform('openaiResponses', session);
  const delta: OpenAIResponsesStreamEventEx = { type: 'response.output_text.delta', ...address, delta: first };
  transform(delta);
  const reasoning: OpenAIResponsesStreamEventEx = { type: 'response.reasoning_text.delta', ...address, delta: token };
  expect(transform(reasoning)[0]).toBe(reasoning);
  const terminal: OpenAIResponsesStreamEventEx = { type: 'response.completed', response: response(token) };
  expect(transform(terminal)).toMatchObject([delta, { type: 'response.completed' }]);
  const failed = createModifierOutputTransform('openaiResponses', session);
  failed(delta);
  const event: OpenAIResponsesStreamEventEx = { type: 'response.failed', response: { ...response(token), status: 'failed' } };
  expect(failed(event)).toEqual([event]);
});

test('without a configured output modifier the stream bypasses all transforms', () => {
  const session = createModifierSession([], { model: 'demo', protocol: 'openaiResponses', stream: true });
  const event: OpenAIResponsesStreamEventEx = { type: 'response.output_text.delta', ...address, delta: 'raw text' };
  expect(createModifierOutputTransform('openaiResponses', session)(event)[0]).toBe(event);
});
