import { test } from 'vitest';

import { DEFAULT_WEB_SEARCH_CONFIG, loadWebSearchConfig, parseWebSearchConfigStrict } from '../src/config.ts';
import type { WebSearchConfig } from '../src/types.ts';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo, createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

test('loadWebSearchConfig strict-parses a stored row and trims valid api keys', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);

  await repo.webSearchConfig.save({
    backend: 'jina',
    tavily: { apiKey: '  tvly-trim  ' },
    microsoftWebIq: { apiKey: '  ms-trim  ' },
    jina: { apiKey: '  jina-trim  ' },
    deepseek: { apiKey: '  deepseek-trim  ' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });

  assertEquals(await loadWebSearchConfig(), {
    backend: 'jina',
    tavily: { apiKey: 'tvly-trim' },
    microsoftWebIq: { apiKey: 'ms-trim' },
    jina: { apiKey: 'jina-trim' },
    deepseek: { apiKey: 'deepseek-trim' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
});

test('parseWebSearchConfigStrict throws on missing required fields', () => {
  assertThrows(
    () => parseWebSearchConfigStrict({ ...DEFAULT_WEB_SEARCH_CONFIG, tavily: {} }),
    Error,
  );
});

test('hosted search and native passthrough each require their own target', () => {
  assertThrows(() => parseWebSearchConfigStrict({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    passthroughOpenAiSearch: { enabled: true, upstreamId: '', model: '' },
  }), Error);
  assertThrows(() => parseWebSearchConfigStrict({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'openai-alpha',
    passthroughOpenAiSearch: { enabled: true, upstreamId: 'up', model: 'm' },
  }), Error);
  assertThrows(() => parseWebSearchConfigStrict({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'openai-alpha',
    openaiAlpha: { upstreamId: 'up', model: 'm', pageBackend: 'openai-alpha' },
  }), Error);
});

test('current SQL schema round-trips search credentials and Alpha search settings', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);

  const config: WebSearchConfig = {
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'openai-alpha',
    microsoftWebIq: { apiKey: 'web-iq-test' },
    deepseek: { apiKey: 'deepseek-test' },
    openaiAlpha: { upstreamId: 'search', model: 'query', pageBackend: 'deepseek' },
    passthroughOpenAiSearch: { enabled: true, upstreamId: 'native', model: 'm' },
  };
  await repo.webSearchConfig.save(config);
  assertEquals(await loadWebSearchConfig(), config);
});
