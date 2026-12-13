import { describe, expect, it, vi } from 'vitest';

import { callApi, callApiNoContent, FlowayMaintenanceError } from '../../src/api/client';

const respond = (response: Response) => () => Promise.resolve(response);

describe('callApi', () => {
  it('surfaces the gateway error message from a failed response', async () => {
    const result = await callApi(respond(Response.json({ error: 'Alias not found' }, { status: 404 })));
    expect(result.error).toEqual({ status: 404, message: 'Alias not found', raw: { error: 'Alias not found' } });
  });

  it('recognizes the maintenance response and the gateway retry interval', async () => {
    const result = await callApi(respond(new Response('Maintenance', {
      status: 503, headers: { 'x-floway-maintenance': '1', 'retry-after': '30' },
    })));
    expect(result.error).toBeInstanceOf(FlowayMaintenanceError);
    expect(result.error).toMatchObject({ status: 503, retryAfterMs: 30_000 });
  });

  it('preserves the maintenance marker for calls that expect no response body', async () => {
    const result = await callApiNoContent(respond(new Response(null, {
      status: 503, headers: { 'x-floway-maintenance': '1', 'retry-after': '30' },
    })));
    expect(result.error).toBeInstanceOf(FlowayMaintenanceError);
    expect(result.error).toMatchObject({ status: 503, retryAfterMs: 30_000 });
  });

  it('parses HTTP-date retry hints and leaves missing or malformed hints unset', async () => {
    const now = Date.UTC(2026, 11, 2);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (const [header, delay] of [[new Date(now + 10_000).toUTCString(), 10_000], ['yesterday-ish', null], [null, null]] as const) {
        const headers = new Headers({ 'x-floway-maintenance': '1' });
        if (header !== null) headers.set('retry-after', header);
        const result = await callApi(respond(new Response(null, { status: 503, headers })));
        expect(result.error).toMatchObject({ retryAfterMs: delay });
      }
    } finally {
      clock.mockRestore();
    }
  });

  it.each([[503, null], [503, '0'], [502, '1']] as const)('keeps an ordinary HTTP error for status %s and marker %s', async (status, marker) => {
    const headers = new Headers({ 'retry-after': '30' });
    if (marker !== null) headers.set('x-floway-maintenance', marker);
    const result = await callApi(respond(Response.json({ error: 'Service unavailable' }, { status, headers })));
    expect(result.error).toEqual({ status, message: 'Service unavailable', raw: { error: 'Service unavailable' } });
  });

  it('reports a body-less 204 as an error, which is what callApiNoContent exists to avoid', async () => {
    const result = await callApi(respond(new Response(null, { status: 204 })));
    expect(result.data).toBeUndefined();
    expect(result.error?.status).toBe(204);
  });

  it('reports a transport failure as status 0 and keeps what was thrown', async () => {
    const thrown = new Error('network down');
    const result = await callApi(() => Promise.reject(thrown));
    expect(result.error).toEqual({ status: 0, message: 'network down', cause: thrown });
  });
});
