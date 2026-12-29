import { expect, test, vi } from 'vitest';

import { createGatewayServices } from '../../../src/pipelines/common/index.ts';
import { createModifierDecision, ModifierDecisionError } from '../../../src/pipelines/decision/modifier.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUser,
  type TestPipelineEnv,
  type UpstreamHandlerMap,
  withUpstreamHandlers,
} from '../common/test-fixtures.ts';
import { seedDecisionModel } from './test-fixtures.ts';
import { createHostScope } from '@floway-dev/pipeline';
import { parseDecisionResponse, serializeDecisionRequest } from '@floway-dev/translate/decision';
import { abortedError, operationOk, protocolError, requireDecisionTarget } from '@floway-dev/upstream';

const reviewInput = 'This is the reviewed text.';
const question = 'Should this request be rejected?';
const head = { status: 200, headers: [] };
const choice = (value: string) => ({
  name: 'review',
  type: 'choice',
  choice: value,
  confidence: 1,
  probabilities: [{ value: 'yes', probability: Number(value === 'yes') }, { value: 'no', probability: Number(value === 'no') }],
});

const review = async (
  env: TestPipelineEnv,
  handler: NonNullable<UpstreamHandlerMap[string]['decision']>,
  signal = new AbortController().signal,
) => {
  const backgroundErrors: unknown[] = [];
  const host = createHostScope({
    signal,
    waitUntil: () => {},
    onBackgroundError: error => { backgroundErrors.push(error); },
  });
  const services = createGatewayServices({
    auth: env.services.auth,
    startedAt: Date.now(),
    runtimeLocation: 'LOCAL',
    bindings: env.bindings,
    dump: null,
    httpCapture: () => { throw new Error('Review unexpectedly captured'); },
    clientSignal: signal,
  });
  const decide = createModifierDecision({ ...host, services });
  try {
    return await withUpstreamHandlers({ custom: { decision: handler } }, () => decide('public-decision', reviewInput, question));
  } finally {
    host.close();
    await host.drainBackground();
    expect(backgroundErrors).toEqual([]);
  }
};

test.each([
  ['openai-decisions', 'yes'],
  ['typesafe-systemone', 'no'],
  ['gemini-decisions', 'yes'],
] as const)('routes a modifier review through %s as the caller and bills once', async (protocol, value) => {
  const user = makeTestUser({ id: 2, isAdmin: false });
  const apiKey = makeTestApiKey({ id: 'restricted', userId: user.id, upstreamIds: ['up_decision'] });
  const env = createTestPipelineEnv({ auth: { user, apiKey } });
  await env.repo.accessRecords.save({
    principal: { kind: 'user', id: user.id },
    scope: { kind: 'upstream', upstreamId: 'up_decision' },
    sortOrder: 0,
    values: { 'Model.Use': true },
  });
  await seedDecisionModel(env, { protocol });
  const answer = await review(env, async (req, scope) => {
    expect(req['inbound.http.headers']).toEqual([]);
    expect(scope.services.auth.apiKey.id).toBe(apiKey.id);
    expect(scope.services.http.capture).toBeUndefined();
    expect(scope.services.dump).toBeNull();
    const target = requireDecisionTarget(req.model);
    expect(target.protocol).toBe(protocol);
    const sent = serializeDecisionRequest(target.protocol, req.model.upstreamModelId, req.payload);
    const options = [{ value: 'yes', description: 'Yes' }, { value: 'no', description: 'No' }];
    expect(sent).toEqual({
      model: 'raw-decision',
      [protocol === 'typesafe-systemone' ? 'state' : 'input']: reviewInput,
      questions: protocol === 'openai-decisions'
        ? [{ name: 'review', type: 'choice', instructions: question, choices: options }]
        : { review: { type: 'choice', instructions: question, criteria: { yes: 'Yes', no: 'No' } } },
    });
    const answers = protocol === 'openai-decisions'
      ? [choice(value)]
      : { review: { type: 'choice', choice: value, confidence: 1, probabilities: { yes: Number(value === 'yes'), no: Number(value === 'no') } } };
    return {
      response: operationOk(head, parseDecisionResponse(protocol, { answers, usage: { input_tokens: 5, total_input_tokens: 5 } })),
    };
  });
  expect(answer).toBe(value === 'yes');
  expect(await env.repo.usage.listAll()).toMatchObject([{
    keyId: apiKey.id,
    requests: 1,
    metrics: [{ metric: 'input_tokens', quantity: '5' }],
  }]);
  expect(await env.repo.performance.listAll()).toMatchObject([{ operation: 'decision', requests: 1 }]);
});

test.each([
  ['no model', {}, false],
  ['user lacks Model.Use', { user: makeTestUser({ isAdmin: false }) }, true],
  ['key excludes upstream', { apiKey: makeTestApiKey({ upstreamIds: ['other'] }) }, true],
] as const)('cannot approve an inaccessible Decision model (%s)', async (_reason, auth, seed) => {
  const env = createTestPipelineEnv({ auth });
  if (seed) await seedDecisionModel(env, { protocol: 'openai-decisions' });
  const handler = vi.fn(async () => { throw new Error('Unexpected dispatch'); });
  await expect(review(env, handler)).rejects.toMatchObject({
    name: 'ModifierDecisionError',
    cause: { kind: 'protocol', head: { status: 404 } },
  });
  expect(handler).not.toHaveBeenCalled();
  expect(await env.repo.usage.listAll()).toEqual([]);
});

test.each([
  { answers: [] },
  { answers: [choice('no'), choice('yes')] },
  { answers: [{ ...choice('no'), name: 'different' }] },
  { answers: [choice('unknown')] },
  { answers: [{ name: 'review', type: 'refusal' }] },
])('rejects an unusable verdict %# instead of treating it as a negative answer', async ({ answers }) => {
  const env = createTestPipelineEnv();
  await seedDecisionModel(env, { protocol: 'openai-decisions' });
  await expect(review(env, async () => ({
    response: operationOk(head, parseDecisionResponse('openai-decisions', { answers })),
  }))).rejects.toBeInstanceOf(ModifierDecisionError);
});

test('keeps failure details in the cause and does not echo the upstream body in the error message', async () => {
  const env = createTestPipelineEnv();
  await seedDecisionModel(env, { protocol: 'openai-decisions' });
  const failure = protocolError(403, { error: { type: 'invalid_request_error', message: reviewInput } });
  await expect(review(env, async () => ({ response: failure }))).rejects.toMatchObject({
    name: 'ModifierDecisionError',
    message: expect.not.stringContaining(reviewInput),
    cause: failure.error,
  });
  const cause = new Error('Review transport failed');
  await expect(review(env, async () => { throw cause; })).rejects.toMatchObject({ cause });
});

test('does not dispatch if the caller has already disconnected', async () => {
  const env = createTestPipelineEnv();
  await seedDecisionModel(env, { protocol: 'openai-decisions' });
  const caller = new AbortController();
  const reason = new Error('Caller left before review');
  caller.abort(reason);
  const handler = vi.fn(async () => { throw new Error('Unexpected dispatch'); });
  await expect(review(env, handler, caller.signal)).rejects.toMatchObject({ name: 'ModifierDecisionError', cause: reason });
  expect(handler).not.toHaveBeenCalled();
});

test.each(['abort', 'timeout'])('terminates the active review upstream on %s', async reason => {
  const env = createTestPipelineEnv();
  await seedDecisionModel(env, { protocol: 'openai-decisions' });
  const caller = new AbortController();
  const ready = Promise.withResolvers<AbortSignal>();
  vi.useFakeTimers();
  try {
    const pending = review(env, async (_req, scope) => {
      ready.resolve(scope.signal);
      await new Promise<void>(resolve => scope.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { response: abortedError(scope.signal) };
    }, caller.signal);
    const upstreamSignal = await ready.promise;
    expect(upstreamSignal.aborted).toBe(false);
    const abortReason = new Error('Caller left');
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'ModifierDecisionError',
      cause: reason === 'abort' ? abortReason : expect.objectContaining({ message: 'Decision review timed out' }),
    });
    if (reason === 'abort') caller.abort(abortReason);
    else await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(upstreamSignal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
