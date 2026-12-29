import { afterEach, describe, expect, it, vi } from 'vitest';

import { encodeBase64UrlJson } from '../../../../src/pipelines/chat/common/lib/base64url-json.ts';
import { EARLY_STREAM_GRACE_PERIOD_MS } from '../../../../src/pipelines/common/stages/early-stream.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey, withUpstreamHandlers } from '../../common/test-fixtures.ts';
import { seedDecisionModel } from '../../decision/test-fixtures.ts';
import {
  createStubResponsesHandlers,
  invokeHttpEntry,
  makeSimpleResponseEvents,
  mountHttpEntryApp,
  seedUpstreamModel,
  withStubResponses,
} from '../openai-responses/fixtures.ts';
import {
  MODIFIED_BODY_MAX_BYTES,
  MODIFIER_TEMPLATES,
  MODIFIER_TEXT_LIMIT,
  resolveClientSettings,
  type Modifier,
  type ModifierTemplateId,
} from '@floway-dev/gateway-contracts';
import { initBackgroundSchedulerResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { ok } from '@floway-dev/pipeline';
import { parseDecisionResponse } from '@floway-dev/translate/decision';
import { operationOk, protocolError } from '@floway-dev/upstream';

const model = 'gpt-test';
const email = 'person@example.invalid';
const rule = (id: ModifierTemplateId, params: Record<string, string> = {}): Modifier => {
  const template = MODIFIER_TEMPLATES.find(t => t.id === id)!;
  return { ...template, name: id, enabled: true, params: { ...template.params, ...params } };
};
const deny = rule('keyword', { keyword: 'DENY', message: 'Local policy' });
const review = rule('decision', { model: 'public-decision', message: 'Not approved' });
const answer = (flagged: boolean) => ({
  response: operationOk({ status: 200, headers: [] }, parseDecisionResponse('openai-decisions', {
    answers: [{
      name: 'review',
      type: 'choice',
      choice: flagged ? 'yes' : 'no',
      confidence: 1,
      probabilities: [{ value: 'yes', probability: Number(flagged) }, { value: 'no', probability: Number(!flagged) }],
    }],
    usage: { input_tokens: 6 },
  })),
});

afterEach(() => {
  vi.useRealTimers();
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('chat modifiers over the compiled HTTP routes', () => {
  it.each([true, false])('restores only the client copy after session writes (stream=%s)', async stream => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const env = createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
    });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({ revision: 0, modifiers: [rule('mask'), rule('restore')] });
    let token = '';
    const result = await withStubResponses({
      onGenerate: async ({ payload }, scope) => {
        const body = JSON.stringify(payload);
        expect(body).not.toContain(email);
        expect(scope.services.dump).toBeNull();
        token = body.match(/<EMAIL_[a-f0-9]{24}_1>/)?.[0] ?? '';
        expect(token).toBeTruthy();
        const events = makeSimpleResponseEvents({ text: token });
        return { response: { kind: 'events', events: events.map(e => ok(e)) } };
      },
    }, () => invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model, instructions: email, input: email, stream, store: true },
    }));
    expect(result.response.status).toBe(200);
    expect(result.bodyText).toContain(email);
    expect(env.dumpStubs.stored).toHaveLength(0);
    const id = result.bodyText.match(/"id":"(resp_[^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    const snapshot = await env.repo.openaiResponsesSnapshots.lookup(apiKey.id, id!, 0);
    expect(snapshot).not.toBeNull();
    const items = await env.repo.openaiResponsesItems.lookupMany(apiKey.id, snapshot!.itemIds, 0);
    expect(items).toHaveLength(snapshot!.itemIds.length);
    expect(JSON.stringify(items)).not.toContain(email);
    expect(items.map(row => row.payload.item)).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: token }),
      expect.objectContaining({ role: 'assistant', content: [expect.objectContaining({ text: token })] }),
    ]));
  });

  it('shortens by Unicode code points, then checks the edited aggregate including separators', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({
      revision: 0,
      modifiers: [
        rule('compact', { limit: '5' }),
        rule('limit', { limit: '7', message: 'Over limit' }),
      ],
    });
    const seen: unknown[] = [];
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seen.push(payload.input);
        return { response: { kind: 'events', events: makeSimpleResponseEvents().map(e => ok(e)) } };
      },
    }, async () => {
      const invoke = (instructions: string) => invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model, instructions, input: '😀文12345中🌐' },
      });
      expect((await invoke('s')).response.status).toBe(200);
      const blocked = await invoke('ss');
      expect(blocked.response.status).toBe(403);
      expect(JSON.parse(blocked.bodyText)).toMatchObject({ error: { message: 'Over limit', code: 'modifier_rejected' } });
    });
    expect(seen).toEqual([[{ type: 'message', role: 'user', content: '😀文…中🌐' }]]);
  });

  it.each([
    ['openaiChatCompletions', '/v1/chat/completions', { messages: [{ role: 'user', content: 'DENY' }] }, 'modifier_rejected'],
    ['anthropicMessages', '/v1/messages', { messages: [{ role: 'user', content: [{ type: 'text', text: 'DENY' }] }] }, 'permission_error'],
    ['geminiGenerateContent', '/v1beta/models/gpt-test:generateContent', { contents: [{ role: 'user', parts: [{ text: 'DENY' }] }] }, 'PERMISSION_DENIED'],
    ['openaiResponsesCompact', '/v1/responses/compact', { input: 'DENY' }, 'modifier_rejected'],
  ] as const)('blocks %s locally in its own protocol before later reviews', async (route, path, body, code) => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({ revision: 0, modifiers: [deny, review] });
    const run = vi.fn(async () => { throw new Error('Reached upstream'); });
    const result = await withStubResponses({ onGenerate: run, onCompact: run }, () =>
      invokeHttpEntry(getCompiledDataPlane().httpRoutes[route], env, { path, body: { ...body, model } }));
    expect(result.response.status).toBe(403);
    expect(result.bodyText).toContain('Local policy');
    expect(result.bodyText).toContain(code);
    expect(run).not.toHaveBeenCalled();
    expect(await env.repo.usage.listAll()).toEqual([]);
  });

  it('sends only edited text for review once, even if the first generation provider fails', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await seedUpstreamModel(env.repo, { upstreamId: 'up_test_2' });
    await seedDecisionModel(env, { protocol: 'openai-decisions' });
    await env.repo.modifiers.save({ revision: 0, modifiers: [rule('redact'), review] });
    const reviewed: unknown[] = [];
    const attempts: string[] = [];
    const generation = createStubResponsesHandlers({
      onGenerate: async ({ upstreamId, payload }) => {
        attempts.push(upstreamId);
        expect(JSON.stringify(payload)).not.toContain(email);
        if (attempts.length === 1) return {
          response: {
            kind: 'error', error: protocolError(503, { error: { type: 'server_error', message: 'Busy' } }).error,
          },
        };
        return { response: { kind: 'events', events: makeSimpleResponseEvents().map(e => ok(e)) } };
      },
    });
    const result = await withUpstreamHandlers({
      custom: {
        ...generation.custom,
        decision: async (req, scope) => {
          expect(req.model.id).toBe('public-decision');
          expect(scope.services.modifiers).toBeUndefined();
          reviewed.push(req.payload.state);
          return answer(false);
        },
      },
    }, () => invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model, input: `Contact ${email}` },
    }));
    expect(result.response.status).toBe(200);
    expect(reviewed).toEqual([{ kind: 'text', value: 'Contact [EMAIL]' }]);
    expect(new Set(attempts).size).toBe(2);
    expect((await env.repo.performance.listAll()).filter(x => x.operation === 'decision')).toHaveLength(1);
  });

  it('keeps a slow Decision denial as HTTP 403 even with early SSE enabled', async () => {
    const env = createTestPipelineEnv({
      auth: {
        clientSettings: resolveClientSettings({ key: { earlyStreamResponse: { mode: 'all', value: true } } }),
      },
    });
    await seedUpstreamModel(env.repo);
    await seedDecisionModel(env, { protocol: 'openai-decisions' });
    await env.repo.modifiers.save({ revision: 0, modifiers: [review] });
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const bg: Promise<unknown>[] = [];
    const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env, { bg });
    const run = vi.fn(async () => { throw new Error('Unexpected generation'); });
    vi.useFakeTimers();
    await withUpstreamHandlers({
      custom: {
        decision: async () => { entered.resolve(); await gate.promise; return answer(true); },
        openaiResponses: run,
      },
    }, async () => {
      let settled = false;
      const request = app.request('/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input: 'review', stream: true }),
      });
      void Promise.resolve(request).then(() => { settled = true; });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(EARLY_STREAM_GRACE_PERIOD_MS + 50);
      expect(settled).toBe(false);
      gate.resolve();
      const response = await request;
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { message: 'Not approved' } });
      await Promise.all(bg);
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed without a configured Decision model and keeps review text out of the error', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({ revision: 0, modifiers: [review] });
    const result = await withStubResponses({}, () =>
      invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, { body: { model, input: email } }));
    expect(result.response.status).toBe(502);
    expect(result.bodyText).not.toContain(email);
    expect(result.bodyText).not.toContain(review.params.model);
    expect(result.bodyText).toContain('modifier_failed');
  });

  it('does not let generate:false skip review on the HTTP endpoint', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({ revision: 0, modifiers: [deny] });
    const result = await withStubResponses({}, () => invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model, generate: false, input: 'DENY' },
    }));
    expect(result.response.status).toBe(403);
    expect(result.bodyText).toContain('Local policy');
  });

  it('applies the current policy to portable summaries created before the policy was enabled', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({
      revision: 0,
      modifiers: [rule('redact'), rule('keyword', { keyword: '[EMAIL]', message: 'Summary reviewed' })],
    });
    const input = [{
      type: 'compaction',
      encrypted_content: encodeBase64UrlJson([{
        type: 'message', role: 'user', content: [{ type: 'input_text', text: email }],
      }]),
    }];
    const result = await withStubResponses({}, () =>
      invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, { body: { model, input } }));
    expect(result.response.status).toBe(403);
    expect(result.bodyText).toContain('Summary reviewed');
    expect(result.bodyText).not.toContain(email);
  });

  it.each([MODIFIER_TEXT_LIMIT + 1, MODIFIED_BODY_MAX_BYTES + 1])('rejects oversize protected input of length %d before dispatch', async length => {
    const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 600 }) } });
    await seedUpstreamModel(env.repo);
    await env.repo.modifiers.save({ revision: 0, modifiers: [rule('redact')] });
    const run = vi.fn(async () => { throw new Error('Should not dial'); });
    const result = await withStubResponses({ onGenerate: run }, () =>
      invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model, input: 'x'.repeat(length) },
      }));
    expect(result.response.status).toBe(413);
    expect(result.bodyText).toContain('modifier_limit');
    expect(env.dumpStubs.stored).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
