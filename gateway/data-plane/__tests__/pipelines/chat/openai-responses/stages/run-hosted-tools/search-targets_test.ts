import { expect, test } from 'vitest';

import { getCompiledDataPlane } from '../../../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../../../common/test-fixtures.ts';
import { invokeHttpEntry, seedUpstreamModel } from '../../fixtures.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import { sseResponse, withMockedFetch } from '@floway-dev/test-utils';

const url = 'https://example.test/page';
const image = 'https://example.test/photo.jpg';
const commands = [
  { search_query: [{ q: 'guide' }], image_query: [{ q: 'sunset' }] },
  { open: [{ ref_id: ` ${url} ` }] },
  { find: [{ ref_id: url, pattern: 'needle' }] },
];

const targets = [
  { api: 'anthropicMessages', path: '/messages', tool: 'tools.0', schema: 'input_schema' },
  { api: 'openaiChatCompletions', path: '/chat/completions', tool: 'tools.0.function', schema: 'parameters' },
  {
    api: 'geminiGenerateContent', path: '/models/gpt-test-wire:streamGenerateContent?alt=sse',
    tool: 'tools.0.functionDeclarations.0', schema: 'parametersJsonSchema',
  },
] as const;

const modelResponse = (api: typeof targets[number]['api'], turn: number): Response => {
  const args = commands[turn];
  const name = 'web_search';
  const id = `call_${turn}`;
  const model = 'gpt-test-wire';
  if (api === 'anthropicMessages') {
    const events = [
      {
        type: 'message_start',
        message: { type: 'message', id: `msg_${turn}`, role: 'assistant', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } },
      },
      { type: 'content_block_start', index: 0, content_block: args ? { type: 'tool_use', name, id, input: {} } : { type: 'text', text: '' } },
      {
        type: 'content_block_delta', index: 0,
        delta: args ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: 'done' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: args ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return sseResponse(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  }
  if (api === 'geminiGenerateContent') {
    const parts = [args ? { functionCall: { name, args } } : { text: 'done' }];
    return sseResponse(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`);
  }
  const delta = args
    ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
    : { role: 'assistant', content: 'done' };
  const chunk = {
    object: 'chat.completion.chunk', id: `chatcmpl_${turn}`, model, created: 1,
    choices: [{ index: 0, delta, finish_reason: args ? 'tool_calls' : 'stop' }],
  };
  return sseResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
};

test.each(targets)('runs all four Responses search operations through $api and reuses the opened page', async ({ api, path, tool, schema }) => {
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, { model: { endpoints: { [api]: {} } } });
  const rounds: { messages?: unknown[]; contents?: unknown[] }[] = [];
  const requests: unknown[] = [];
  const { response, bodyText } = await withMockedFetch(async request => {
    if (request.url === `https://custom.example.com${path}`) {
      rounds.push(await request.json() as typeof rounds[number]);
      return modelResponse(api, rounds.length - 1);
    }
    requests.push({ method: request.method, url: request.url, body: await request.json() });
    if (request.url === 'https://api.tavily.com/search') {
      return Response.json({ results: [{ title: 'Guide', url, content: 'Travel tips', images: [image] }] });
    }
    if (request.url === 'https://api.tavily.com/extract') return Response.json({ results: [{ url, raw_content: 'A needle here' }] });
    throw new Error(`Unexpected request ${request.url}`);
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
    body: {
      model: model.id, input: 'Look up the guide', max_tool_calls: 3,
      tools: [{ type: 'web_search', search_content_types: ['text', 'image'] }],
      include: ['web_search_call.results'],
    },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(rounds).toHaveLength(4);
  expect(rounds[0]).toHaveProperty(`${tool}.name`, 'web_search');
  const properties = `${tool}.${schema}.properties`;
  for (const extra of ['click', 'screenshot', 'finance', 'weather', 'sports', 'time', 'open.items.properties.lineno']) {
    expect(rounds[0]).not.toHaveProperty(`${properties}.${extra}`);
  }
  expect(rounds[0]).toHaveProperty(`${properties}.response_length.enum`, ['short', 'medium', 'long']);
  for (const [key, required] of Object.entries({ search_query: ['q'], image_query: ['q'], open: ['ref_id'], find: ['ref_id', 'pattern'] })) {
    const field = `${tool}.${schema}.properties.${key}`;
    expect(rounds[0]).toHaveProperty(`${field}.type`, 'array');
    expect(rounds[0]).toHaveProperty(`${field}.items.required`, required);
    if (key === 'open' || key === 'find') expect(rounds[0]).toHaveProperty(`${field}.maxItems`, 1);
  }
  const feedback = [expect.stringMatching(/Travel tips.*photo\.jpg/s), 'A needle here', expect.stringContaining('A [needle] here')];
  for (const [index, content] of feedback.entries()) {
    const next = rounds[index + 1]!;
    const id = `call_${index}`;
    if (api === 'anthropicMessages') {
      expect(next.messages?.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] });
    } else if (api === 'openaiChatCompletions') {
      expect(next.messages?.at(-1)).toMatchObject({ role: 'tool', tool_call_id: id, content });
    } else {
      expect(next.contents?.at(-1)).toMatchObject({ role: 'user', parts: [{ functionResponse: { name: 'web_search', response: { output: content } } }] });
    }
  }
  expect(requests).toMatchObject([
    { method: 'POST', url: 'https://api.tavily.com/search', body: { query: 'guide' } },
    { method: 'POST', url: 'https://api.tavily.com/search', body: { query: 'sunset', include_images: true } },
    { method: 'POST', url: 'https://api.tavily.com/extract', body: { urls: [url] } },
  ]);
  const { output } = JSON.parse(bodyText) as OpenAIResponsesResultEx;
  expect(output.filter(item => item.type === 'web_search_call')).toMatchObject([
    {
      action: { type: 'search', queries: ['guide', 'sunset'] },
      results: [{ type: 'text_result' }, { type: 'image_result', image_url: image, source_website_url: url }],
    },
    { action: { type: 'open_page', url } },
    { action: { type: 'find_in_page', url, pattern: 'needle' } },
  ]);
  expect(output.filter(item => item.type === 'message')).toMatchObject([{ content: [{ text: 'done' }] }]);
  const usage = await env.repo.webSearchUsage.listAll();
  expect(usage).toHaveLength(2);
  expect(usage).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'search', requests: 2 }),
    expect.objectContaining({ action: 'fetch_page', requests: 1 }),
  ]));
});
