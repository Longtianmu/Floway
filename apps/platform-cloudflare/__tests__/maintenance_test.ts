import { expect, test, vi } from 'vitest';

import maintenance, { ExecutionDO } from '../maintenance.ts';
import { ExecutionDO as GatewayExecutionDO } from '../src/execution-do.ts';
import type { SqlDatabase } from '@floway-dev/platform';

test.each([
  ['GET', '/api/upstreams'],
  ['HEAD', '/api/health'],
  ['POST', '/v1/responses'],
  ['PATCH', '/api/upstreams/example'],
  ['DELETE', '/api/keys/example'],
  ['OPTIONS', '/v1/models'],
  ['POST', '/api/deployment-readiness'],
  ['HEAD', '/api/deployment-readiness'],
])('maintenance responds to %s %s with a retryable, uncached 503', async (method, path) => {
  const env = { get DB(): SqlDatabase { throw new Error('Maintenance accessed D1 outside the readiness probe'); } };
  const response = await maintenance.fetch(new Request(`https://example.test${path}`, { method }), env);
  expect(response.status).toBe(503);
  expect(response.headers.get('x-floway-maintenance')).toBe('1');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('retry-after')).toBe('30');
  if (method === 'HEAD') expect(response.body).toBeNull();
  else expect(await response.text()).toContain('Floway');
});

test.each([true, false])('maintenance reports the bound storage readiness (%s) with its version marker', async ready => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const all = vi.fn(async () => ({ success: ready, results: [], meta: {} }));
    const prepare = vi.fn(() => ({ all, first: vi.fn(), bind: vi.fn(), run: vi.fn() }));
    const response = await maintenance.fetch(new Request('https://example.test/api/deployment-readiness?probe=123'), {
      DB: { prepare, exec: vi.fn() },
    });
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('upstream_models'));
    expect(all).toHaveBeenCalledOnce();
    expect(response.status).toBe(ready ? 200 : 503);
    expect(response.headers.get('x-floway-maintenance')).toBe('1');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ ready });
  } finally {
    errors.mockRestore();
  }
});

test('the maintenance cron leaves bindings idle and schedules no work', async () => {
  const readBinding = vi.fn(() => { throw new Error('Maintenance accessed a binding'); });
  const waitUntil = vi.fn();
  await Reflect.apply(maintenance.scheduled, maintenance, [{}, new Proxy({}, { get: readBinding }), { waitUntil }]);
  expect(readBinding).not.toHaveBeenCalled();
  expect(waitUntil).not.toHaveBeenCalled();
});

test('the maintenance version retains the configured Durable Object class', () => {
  expect(ExecutionDO).toBe(GatewayExecutionDO);
});
