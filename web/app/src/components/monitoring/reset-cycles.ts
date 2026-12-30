import type { InferRequestType } from 'hono/client';

import { api, callApi, type ApiResult, type GlobalError } from '../../api/client';
import { ensureUpstreamKindsResolved, upstreamWebRegistry, useUpstreamWebRegistration } from '../../upstreams';
import { isResetRange, type DashboardRange } from './dashboard-time';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';

type Source = { id: string; kind?: string };

// Only resolve the selected vendor, before committing a filtered overview.
export const prepareResetSource = async (id: string | null, sources: readonly Source[]) => {
  if (id === null) return;
  const kind = sources.find(source => source.id === id)?.kind;
  if (kind) await ensureUpstreamKindsResolved([kind]);
};

export const useResetUpstreamId = (id: string | null, sources: readonly Source[] | undefined) => {
  const kind = id === null ? null : sources?.find(source => source.id === id)?.kind;
  const registration = useUpstreamWebRegistration(kind ?? null);
  return registration?.resolveMetricDisplays ? id : null;
};

export const readMetricSeries = async (upstreamId: string, signal: AbortSignal, before: number) => {
  const result = await callApi(() => api.api['upstream-metrics'].series.$get({ query: { upstream_id: upstreamId, before } }, { init: { signal } }));
  const kind = result.data?.kind;
  if (kind && !signal.aborted) await ensureUpstreamKindsResolved([kind]);
  return result;
};

type MetricSeries = NonNullable<Awaited<ReturnType<typeof readMetricSeries>>['data']>;

export const resetWindows = ({ kind, records }: MetricSeries) => {
  if (kind === null) return [];
  const registryVersion = upstreamWebRegistry.getVersion();
  const series = upstreamWebRegistry.find(kind)?.resolveMetricDisplays?.(records, { quotaDisplay: 'remaining' }) ?? [];
  return series.flatMap(({ identity, display }) => display.resetAt === undefined ? [] : [{
    identity, display, key: upstreamMetricIdentityKey(identity), rule: { kind, full: display.resetAt, registryVersion },
  }]);
};

type ResetQuery = InferRequestType<(typeof api.api)['upstream-metrics']['resets']['$post']>['json'];

const readResets = (json: ResetQuery, signal: AbortSignal) =>
  callApi(() => api.api['upstream-metrics'].resets.$post({ json }, { init: { signal } }));

export type ResetWindow = ReturnType<typeof resetWindows>[number];
export type ResetPage = { starts: number[]; end: number | null; older: boolean };

export const loadResetPage = async (
  upstreamId: string, { identity, rule }: ResetWindow, at: number, end: number | null, signal: AbortSignal,
): Promise<ApiResult<ResetPage>> => {
  const result = await readResets({
    upstream_id: upstreamId, kind: rule.kind, metric: identity, full: rule.full, view: 'history', before: end ?? at,
  }, signal);
  if (result.error) return result;
  return { data: { starts: result.data.starts, end, older: result.data.hasMore } };
};

// Recheck URL boundaries against the selected upstream. Only an open cycle follows a new reset.
export const resolveResetRange = async (
  upstreamId: string | null, range: DashboardRange, at: number, signal: AbortSignal,
): Promise<{ range: DashboardRange; error: GlobalError | null }> => {
  if (!isResetRange(range)) return { range, error: null };
  const fallback = { range: 'today', error: null } as const;
  if (range.upstreamId !== upstreamId || range.start >= at) return fallback;
  let { rule } = range;
  if (rule?.registryVersion !== upstreamWebRegistry.getVersion()) {
    const series = await readMetricSeries(upstreamId, signal, at);
    if (series.error) return { range, error: series.error };
    const key = upstreamMetricIdentityKey(range.metric);
    rule = resetWindows(series.data).find(item => item.key === key)?.rule;
    if (!rule) return fallback;
  }
  const result = await readResets({
    upstream_id: upstreamId, kind: rule.kind, metric: range.metric, full: rule.full, view: 'cycle',
    before: at, ...(range.end !== null && { from: range.start }),
  }, signal);
  if (result.error) return result.error.status === 404 ? fallback : { range, error: result.error };
  const [start, next] = result.data.starts;
  const end = range.end === null ? null : next;
  if (start === undefined || end === undefined || (end !== null && start !== range.start)) return fallback;
  const unchanged = rule === range.rule && start === range.start && end === range.end;
  return { range: unchanged ? range : { ...range, rule, start, end }, error: null };
};
