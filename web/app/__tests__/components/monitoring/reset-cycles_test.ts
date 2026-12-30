import { afterEach, expect, test, vi } from 'vitest';

import { resolveResetRange } from '../../../src/components/monitoring/reset-cycles';
import { resetHistory } from './reset-fixture';

const loadedAt = Date.UTC(2026, 9, 10, 14, 30);
afterEach(() => vi.unstubAllGlobals());

test('a newly observed reset advances the current cycle but leaves the applied historical cycle fixed', async () => {
  const history = resetHistory(loadedAt);
  const open = history.range(0);
  const previous = history.range(1);
  const nextStart = loadedAt + 60_000;
  history.metrics[0]!.starts.unshift(nextStart);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    history.respond(new URL(input instanceof Request ? input.url : String(input), 'http://localhost'), init)));
  const signal = new AbortController().signal;
  const current = await resolveResetRange(history.upstreamId, open, nextStart + 1, signal);
  expect(current).toMatchObject({ range: { ...open, start: nextStart }, error: null });
  const historical = await resolveResetRange(history.upstreamId, previous, nextStart + 1, signal);
  expect(historical).toMatchObject({ range: previous, error: null });
});

test('a history request failure cannot silently substitute a calendar range', async () => {
  const history = resetHistory(loadedAt);
  const range = history.range(0);
  const fetcher = vi.fn(async () => Response.json({ error: 'History unavailable' }, { status: 500 }));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  await expect(resolveResetRange(history.upstreamId, range, loadedAt, signal)).resolves.toMatchObject({
    range, error: { message: 'History unavailable' },
  });
  await expect(resolveResetRange(history.upstreamId, '7d', loadedAt, signal)).resolves.toEqual({ range: '7d', error: null });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
