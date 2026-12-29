import { expect, test } from 'vitest';

import {
  buildMockUpstreamRecord,
  flushAsyncWork,
  requestAppWithWarmModels,
  setupAppTest,
  sseAnthropicMessagesResponse,
  sseOpenAIChatCompletionsResponse,
  sseResponse,
} from '../../../test-utils/app.ts';
import { MODIFIER_TEMPLATES, type Modifier, type ModifierTemplateId } from '@floway-dev/gateway-contracts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const email = 'alice@example.invalid';
const model = 'chat';
const maskedEmail = (value: unknown): string => {
  const match = JSON.stringify(value).match(/<EMAIL_[a-f0-9]{24}_1>/);
  expect(match).not.toBeNull();
  return match![0];
};
const toolArgs = (contact: string) => ({ recipient: { contact }, limit: 3, copy: false });
const rule = (id: ModifierTemplateId, params: Record<string, string> = {}): Modifier => {
  const template = MODIFIER_TEMPLATES.find(t => t.id === id)!;
  return { ...template, name: id, enabled: true, params: { ...template.params, ...params } };
};

const setup = async () => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    config: { baseUrl: 'https://example.invalid', modelsFetch: { enabled: false } },
  }), {
    manualModels: [
      {
        upstreamModelId: model,
        publicModelId: model,
        kind: 'generation',
        endpoints: { openaiChatCompletions: {}, anthropicMessages: {}, geminiGenerateContent: {} },
      },
      {
        upstreamModelId: 'wire-review',
        publicModelId: 'review',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'openai-decisions' },
      },
    ],
  });
  await repo.modifiers.save({
    revision: 0,
    modifiers: [rule('mask'), rule('decision', { model: 'review' }), rule('restore')],
  });
  const post = (path: string, body: unknown) => requestAppWithWarmModels(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify(body),
  });
  return { repo, post };
};

const chat = (contact: string) => ({
  model,
  messages: [
    { role: 'user', content: `Find ${contact}` },
    {
      role: 'assistant',
      tool_calls: [{ id: 'call1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify(toolArgs(contact)) } }],
    },
    { role: 'tool', tool_call_id: 'call1', content: `Found ${contact}` },
  ],
});

const messages = (contact: string) => ({
  model,
  max_tokens: 100,
  messages: [
    { role: 'user', content: [{ type: 'text', text: `Find ${contact}` }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call1', name: 'lookup', input: toolArgs(contact) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call1', content: [{ type: 'text', text: `Found ${contact}` }] }] },
  ],
});

const gemini = (contact: string) => ({
  contents: [
    { role: 'user', parts: [{ text: `Find ${contact}` }] },
    { role: 'model', parts: [{ functionCall: { name: 'lookup', args: toolArgs(contact) } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { content: `Found ${contact}` } } }] },
  ],
});

const routes = [
  {
    path: '/v1/chat/completions', upstream: '/chat/completions', body: chat,
    reply: (token: string) => sseOpenAIChatCompletionsResponse({
      id: 'chatcmpl-1', model, created: 1,
      choices: [{ message: { role: 'assistant', content: token }, finish_reason: 'stop' }],
    }),
    expected: () => ({ choices: [{ message: { content: email } }] }),
  },
  {
    path: '/v1/messages', upstream: '/messages', body: messages,
    reply: (token: string) => sseAnthropicMessagesResponse({
      id: 'msg_1', model, content: [{ type: 'text', text: token }], usage: { input_tokens: 7, output_tokens: 4 },
    }),
    // Affinity data may add a separate redacted_thinking block.
    expected: () => ({ content: expect.arrayContaining([expect.objectContaining({ type: 'text', text: email })]) }),
  },
  {
    path: '/v1beta/models/chat:generateContent', upstream: '/models/chat:streamGenerateContent', body: gemini,
    reply: (token: string) => {
      const parts = [
        { text: token.slice(8) },
        { functionCall: { name: 'notify', args: toolArgs(token) } },
      ];
      return sseResponse([
        { data: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: token.slice(0, 8) }] } }] } },
        { data: { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts } }] } },
      ]);
    },
    expected: (token: string) => ({
      candidates: [{ content: { parts: [{ text: email }, { functionCall: { name: 'notify', args: toolArgs(token) } }] } }],
    }),
  },
] as const;

test.each(routes)('$path masks all three input locations before review and restores client text only', async route => {
  const { post } = await setup();
  const sent: { path: string; body: unknown }[] = [];
  let token = '';
  const response = await withMockedFetch(async req => {
    const path = new URL(req.url).pathname;
    const body = await req.json();
    sent.push({ path, body });
    if (path === '/v1/decisions') return jsonResponse({
      answers: [{
        type: 'choice', name: 'review', choice: 'no', confidence: 1,
        probabilities: [{ value: 'yes', probability: 0 }, { value: 'no', probability: 1 }],
      }],
    });
    token = maskedEmail(body);
    return route.reply(token);
  }, () => post(route.path, route.body(email)));
  const result = await response.json();
  await flushAsyncWork();
  expect(sent.map(call => call.path)).toEqual(['/v1/decisions', route.upstream]);
  expect(token).not.toBe('');
  expect(JSON.stringify(sent)).not.toContain(email);
  expect(sent[0].body).toMatchObject({ model: 'wire-review', input: `Find ${token}\n${token}\nFound ${token}` });
  expect(sent[1].body).toMatchObject(route.body(token));
  expect(response.status).toBe(200);
  expect(result).toMatchObject(route.expected(token));
  expect(JSON.stringify(result).split(email)).toHaveLength(2);
});

test.each([
  {
    path: '/v1/messages/count_tokens', upstream: '/messages/count_tokens',
    body: messages, output: { input_tokens: 7 },
  },
  {
    path: '/v1beta/models/chat:countTokens', upstream: '/models/chat:countTokens',
    body: (contact: string) => ({ generateContentRequest: { model: 'models/chat', ...gemini(contact) } }),
    output: { totalTokens: 7 },
  },
])('$path masks the token-counting request without running the reviewer', async route => {
  const { post, repo } = await setup();
  const sent: { path: string; body: unknown }[] = [];
  const response = await withMockedFetch(async req => {
    sent.push({ path: new URL(req.url).pathname, body: await req.json() });
    return jsonResponse(route.output);
  }, () => post(route.path, route.body(email)));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(route.output);
  await flushAsyncWork();
  expect(sent.map(call => call.path)).toEqual([route.upstream]);
  expect(JSON.stringify(sent)).not.toContain(email);
  expect(sent[0].body).toMatchObject(route.body(maskedEmail(sent[0].body)));
  expect(await repo.usage.listAll()).toEqual([]);
});
