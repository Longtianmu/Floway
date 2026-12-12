import { upstreamRegistry, type UpstreamKind, type UpstreamMetricIdentity, type UpstreamRecord } from '@floway-dev/upstream';

export const metricDisplayResolverForKind = (kind: UpstreamKind) =>
  upstreamRegistry.get(kind).resolveUpstreamMetricDisplay;

export const readUpstreamMetricResetAt = (record: UpstreamRecord, metric: UpstreamMetricIdentity): number | null => {
  const reported = upstreamRegistry.get(record.kind).readUpstreamMetricResetAt?.(record, metric);
  const instant = typeof reported === 'string' ? Date.parse(reported) : NaN;
  return Number.isFinite(instant) ? instant : null;
};
