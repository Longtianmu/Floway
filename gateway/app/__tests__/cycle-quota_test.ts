import { expect, it } from 'vitest';

import { buildChatGPTUpstreamRecord, buildMockUpstreamRecord, requestApp, setupAppTest } from './test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { upstreamMetricIdentityKey, type UpstreamMetricIdentity } from '@floway-dev/upstream';

const time = (hour: number, minute = 0) => Date.UTC(2026, 10, 18, hour, minute);
const quotaUrl = (upstreamId: string, identity: UpstreamMetricIdentity, cycleStart?: number) => {
  const search = new URLSearchParams({ upstream_id: upstreamId, before: String(time(7)), cycle_metric: upstreamMetricIdentityKey(identity) });
  if (cycleStart !== undefined) search.set('cycle_start', String(cycleStart));
  return `/api/upstream-reset-cycles?${search}`;
};

it('estimates the requested cycle from its own priced hours, with upstream audit scope', async () => {
  const { repo, apiKey } = await setupAppTest();
  const upstreamId = 'chatgpt-cycles';
  await saveUpstreamForTest(repo.upstreams, buildChatGPTUpstreamRecord({ id: upstreamId }));
  const headers = { 'x-api-key': apiKey.key };
  const metric = { name: 'quota.window.used_percent', labels: { limit: 'premium', window_seconds: 18_000 } };
  const spark = { ...metric, labels: { ...metric.labels, limit: 'spark' } };
  for (const identity of [metric, spark]) {
    for (const [timestamp, value] of [
      [time(0, 45), 75], [time(1, 17), 0], [time(3, 35), 25], [time(6, 5), 80], [time(6, 17), 0], [time(6, 45), 10],
    ] as const) await repo.upstreamMetrics.record({ upstreamId, ...identity, timestamp, value });
  }
  const cost = (clock: number, quantity: string, unitPrice: string | null, upstream = upstreamId) => repo.usage.set({
    keyId: apiKey.id, model: 'model', upstream, hour: new Date(time(clock)).toISOString().slice(0, 13),
    pricingSelector: {}, requests: 1, metrics: [{ metric: 'input_tokens', quantity, unitPrice }],
  });
  await cost(0, '1000', '1');
  await cost(1, '6', '1');
  await cost(3, '4', '1');
  await cost(5, '2000', '1');
  await cost(6, '2', '1');
  await cost(3, '2000', '1', 'another-upstream');

  const url = quotaUrl(upstreamId, metric);
  expect(await (await requestApp(url, { headers })).json()).toEqual({ upstreamId, supported: false, metrics: [] });
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId },
    sortOrder: 0,
    values: { 'Upstream.Audit': true },
  });
  const request = async (path: string) => {
    const response = await requestApp(path, { headers });
    expect(response.status).toBe(200);
    return await response.json();
  };
  expect(await request(url)).toMatchObject({ quota: { kind: 'estimated', usd: '20' } });
  expect(await request(quotaUrl(upstreamId, metric, time(1, 17)))).toMatchObject({ quota: { kind: 'estimated', usd: '40' } });
  expect(await request(quotaUrl(upstreamId, metric, time(0)))).not.toHaveProperty('quota');
  expect(await request(quotaUrl(upstreamId, spark))).toMatchObject({ quota: { kind: 'unavailable', reason: 'scope' } });
  await cost(3, '4', null);
  expect(await request(quotaUrl(upstreamId, metric, time(1, 17)))).toMatchObject({ quota: { kind: 'unavailable', reason: 'prices' } });
});

it('reports the absolute allowance observed at the selected refill instead of estimating it from spend', async () => {
  const { repo, adminSession } = await setupAppTest();
  const upstreamId = 'up_copilot';
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: upstreamId, kind: 'copilot' }));
  const identity = { name: 'quota.remaining', labels: { quota: 'chat' } };
  for (const [timestamp, value, allowance] of [[time(0), 25, 200], [time(1), 200, 200], [time(5), 90, 400]] as const) {
    await repo.upstreamMetrics.record({ upstreamId, ...identity, timestamp, value });
    await repo.upstreamMetrics.record({ upstreamId, ...identity, name: 'quota.entitlement', timestamp, value: allowance });
  }
  const headers = { 'x-floway-session': adminSession };
  const response = await requestApp(quotaUrl(upstreamId, identity), { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ quota: { kind: 'reported', amount: 200, unit: 'count' } });
});

it('publishes observed reset windows only for an upstream the operator may audit', async () => {
  const { repo, apiKey } = await setupAppTest();
  const headers = { 'x-api-key': apiKey.key };
  const upstreamId = 'cycles';
  const query = (before: string) => `/api/upstream-reset-cycles?upstream_id=${upstreamId}&before=${before}`;
  await saveUpstreamForTest(repo.upstreams, buildChatGPTUpstreamRecord({ id: upstreamId }));
  await expect((await requestApp(query('600000'), { headers })).json()).resolves.toEqual({ upstreamId, supported: false, metrics: [] });
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId },
    sortOrder: 0,
    values: { 'Upstream.Audit': true },
  });
  await expect((await requestApp(query('600000'), { headers })).json()).resolves.toEqual({ upstreamId, supported: true, metrics: [] });
  const identity = { name: 'quota.window.used_percent', labels: { limit: 'codex', window_seconds: 18_000 } };
  for (const [minute, value] of [[0, 0], [1, 20], [2, 0], [3, 0], [4, 30], [5, 0], [6, 60], [7, 0]] as const) {
    await repo.upstreamMetrics.record({ upstreamId, ...identity, timestamp: minute * 60_000, value });
  }
  await repo.upstreamMetrics.record({ upstreamId, name: 'credits.balance', labels: {}, timestamp: 0, value: 100 });
  const response = await requestApp(query('600000'), { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    upstreamId, supported: true,
    metrics: [{
      identity, display: { name: '', labelKey: 'monitoring.upstreams.series.remaining', windowSeconds: 18_000 },
      starts: [420_000, 300_000, 120_000],
    }],
  });
  expect((await requestApp(query('-1'), { headers })).status).toBe(400);
  await repo.upstreams.delete(upstreamId);
  await expect((await requestApp(query('600000'), { headers })).json()).resolves.toEqual({ upstreamId, supported: false, metrics: [] });
});
