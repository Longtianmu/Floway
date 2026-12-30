import type { DashboardResetRange } from '../../../src/components/monitoring/dashboard-time';

export const resetHistory = (at: number, upstreamId = 'up-1') => {
  const metrics = ([
    ['five_hour', [3, 8, 13, 18]],
    ['seven_day', [72, 240, 408]],
  ] as const).map(([quota, hours]) => ({
    identity: { name: 'quota.utilization', labels: { quota } },
    starts: hours.map(hour => at - hour * 3_600_000 + 10 * 60_000),
  }));
  const range = (offset: number, index = 0): DashboardResetRange => {
    const { identity, starts } = metrics[index]!;
    return { kind: 'reset-cycle', upstreamId, metric: identity, start: starts[offset]!, end: starts[offset - 1] ?? null };
  };
  const respond = (url: URL, init?: RequestInit) => {
    if (url.pathname === '/api/plugins/web-runtime') return Response.json({ plugins: [] });
    if (url.pathname === '/api/upstream-metrics/series') {
      const records = url.searchParams.has('before') ? metrics.map(({ identity, starts }) => ({
        upstreamId, ...identity, timestamp: starts[0], value: 0,
      })) : [];
      return Response.json({ kind: 'claude-code', records });
    }
    if (url.pathname !== '/api/upstream-metrics/resets') throw new Error(`Unexpected request to ${url.pathname}`);
    const { metric, from, before, view } = JSON.parse(String(init?.body));
    const { starts } = metrics.find(item => item.identity.labels.quota === metric.labels.quota)!;
    const page = starts.filter(time => time < before && (from === undefined || time >= from));
    if (from !== undefined) page.reverse();
    const limit = view === 'cycle' ? (from === undefined ? 1 : 2) : 24;
    return Response.json({ starts: page.slice(0, limit), hasMore: page.length > limit });
  };
  return { upstreamId, metrics, range, respond };
};
