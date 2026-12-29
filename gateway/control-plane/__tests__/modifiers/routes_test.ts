import { expect, test, vi } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import type { Modifier } from '@floway-dev/gateway-contracts';

const request = (
  method: 'GET' | 'PUT' | 'POST',
  credentials: Record<string, string>,
  body?: unknown,
) => requestApp(method === 'POST' ? '/api/modifiers/preview' : '/api/modifiers', {
  method,
  headers: { 'content-type': 'application/json', ...credentials },
  ...(method !== 'GET' ? { body: JSON.stringify(body) } : {}),
});

const input: Modifier = {
  id: 'email',
  name: 'Hide email addresses',
  stage: 'input',
  enabled: true,
  expression: 'replace(text, params.pattern, params.replacement)',
  params: { pattern: '@example[.]com', replacement: '[HIDDEN]' },
};

const review: Modifier = {
  id: 'review',
  name: 'Review',
  stage: 'request',
  enabled: true,
  expression: 'ctx.decision(params.model, text, params.question) ? params.message : ""',
  params: { model: 'decision-model', question: 'Should this be blocked?', message: 'Blocked by review' },
};

const preview = {
  text: 'name@example.com',
  model: 'demo',
  modifiers: [input, review],
  decision: true,
};

test('all modifier routes require Modifier.Manage before reading a request body', async () => {
  const { repo, apiKey, adminKey, adminSession } = await setupAppTest();
  const member = await repo.sessions.create(apiKey.userId, null);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'self' },
    sortOrder: 0,
    values: { 'Permission.View': true },
  });
  await repo.apiKeys.save({ ...apiKey, id: 'admin', key: 'test-admin-api-key', userId: 1, serverSecret: '11'.repeat(32) });
  const denied: Record<string, string>[] = [
    { 'x-floway-session': member.id },
    { 'x-api-key': apiKey.key },
    { 'x-api-key': 'test-admin-api-key' },
  ];
  for (const method of ['GET', 'PUT', 'POST'] as const) {
    expect((await request(method, {}, {})).status).toBe(401);
    for (const headers of denied) {
      expect((await request(method, headers, {})).status).toBe(403);
    }
  }
  for (const headers of denied) {
    const me = await requestApp('/auth/me', { headers });
    expect(me.status).toBe(200);
    expect((await me.json()).user.canManageModifiers).toBe(false);
  }
  const allowed: Record<string, string>[] = [
    { 'x-floway-session': adminSession },
    { 'x-floway-admin-key': adminKey },
  ];
  for (const headers of allowed) {
    const me = await requestApp('/auth/me', { headers });
    expect((await me.json()).user.canManageModifiers).toBe(true);
    const response = await request('GET', headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ revision: 0, modifiers: [] });
  }
});

test('saves and reorders modifiers with revision checks and rejects invalid drafts without a write', async () => {
  const { adminSession } = await setupAppTest();
  const headers = { 'x-floway-session': adminSession };
  const chain = [input, { ...review, enabled: false }];
  const saved = await request('PUT', headers, { revision: 0, modifiers: chain });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ revision: 1, modifiers: chain });
  const reordered = await request('PUT', headers, { revision: 1, modifiers: chain.toReversed() });
  expect(reordered.status).toBe(200);
  expect((await request('PUT', headers, { revision: 1, modifiers: [] })).status).toBe(409);

  for (const invalid of [
    { revision: 2, modifiers: [input, input] },
    { revision: 2, modifiers: [input], preview },
    { revision: 2, modifiers: [{ ...input, stage: 'unknown' }] },
    { modifiers: [] },
  ]) {
    expect((await request('PUT', headers, invalid)).status).toBe(400);
  }
  const bad = [{ ...input, expression: 'replace(' }];
  for (const response of [
    await request('PUT', headers, { revision: 2, modifiers: bad }),
    await request('POST', headers, { ...preview, modifiers: bad }),
  ]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_modifier', modifierId: input.id });
  }
  expect(await (await request('GET', headers)).json()).toEqual({ revision: 2, modifiers: chain.toReversed() });
});

test('preview applies drafts with a simulated Decision and does not contact an upstream or persist data', async () => {
  const { repo, adminKey } = await setupAppTest({ upstream: null });
  const headers = { 'x-floway-admin-key': adminKey };
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected upstream request'));
  try {
    const blocked = await request('POST', headers, preview);
    expect(blocked.status).toBe(200);
    expect(blocked.headers.get('cache-control')).toBe('no-store');
    expect(await blocked.json()).toMatchObject({
      action: 'reject',
      message: 'Blocked by review',
      steps: [
        { id: 'email', after: 'name[HIDDEN]' },
        { id: 'review', action: 'reject' },
      ],
    });
    const accepted = await request('POST', headers, { ...preview, decision: false });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ action: 'pass', output: 'name[HIDDEN]' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await repo.modifiers.get()).toEqual({ revision: 0, modifiers: [] });
  } finally {
    fetch.mockRestore();
  }
});

test('preview reports evaluation failures without returning the evaluated input', async () => {
  const { adminSession } = await setupAppTest();
  const result = await request('POST', { 'x-floway-session': adminSession }, {
    ...preview,
    modifiers: [{ ...input, expression: 'string(int(text))' }],
  });
  expect(result.status).toBe(400);
  const body = await result.json();
  expect(body).toMatchObject({ code: 'modifier_runtime_error', modifierId: input.id });
  expect(JSON.stringify(body)).not.toContain(preview.text);
});
