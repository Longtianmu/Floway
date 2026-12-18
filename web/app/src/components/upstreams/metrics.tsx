import { useMemo, useState } from 'react';

import type { ApiResult, GlobalError } from '../../api/client';
import type { UpstreamRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { useUserPreferences } from '../../stores/use-preferences';
import { useUpstreamWebRegistration } from '../../upstreams';
import { CycleQuota } from '../monitoring/cycle-quota';
import { MonitoringFilterFields } from '../monitoring/dimension-controls';
import { changeMonitoringFilter, changeMonitoringGroupBy } from '../monitoring/filter-state';
import { loadWithResetCycles, type ResetCycleHistory } from '../monitoring/reset-cycles';
import { MonitoringTimeRange } from '../monitoring/time-range';
import { UpstreamMetricsChartSection } from '../upstream-metrics/chart';
import { loadUpstreamMetrics } from '../upstream-metrics/data';
import { resolveUpstreamMetricDisplays } from '../upstream-metrics/display-name';
import { buildUpstreamMetricsChart } from '../upstream-metrics/plot';
import type { UsageOverviewLoader } from '../usage/data';
import { usageDimensions } from '../usage/dimensions';
import { UsageGrouping } from '../usage/grouping';
import { TokenUsageCharts } from '../usage/token-charts';
import type { UsageFilters, UsageGroupBy, UsageMetric, UsageOverviewResponse, UsageRange } from '../usage/types';
import { LinkedChartHoverProvider } from '@floway-dev/web-charts';
import { TableExpansionRow, PANEL_INSET_CLASS, PANEL_STACK_CLASS } from '@floway-dev/web-ui';

export type UpstreamMetricsQuery = {
  upstreamId: string | null;
  range: UsageRange;
  groupBy: UsageGroupBy;
  filters: UsageFilters;
};

export const loadUpstreamMetricsPanel = async (query: UpstreamMetricsQuery, loadedAt: number, signal: AbortSignal, loadUsageOverview: UsageOverviewLoader): Promise<ApiResult<UpstreamMetricsData>> => {
  const { upstreamId } = query;
  if (upstreamId === null) throw new TypeError('Upstream metrics require an upstream ID');
  const loaded = await loadWithResetCycles(upstreamId, query.range, loadedAt, signal, range => Promise.all([
    loadUsageOverview(range, query.groupBy, query.filters, loadedAt, signal),
    loadUpstreamMetrics(upstreamId, range, loadedAt, signal),
  ]));
  if (loaded.data === null) return { error: loaded.error };
  const [usage, metrics] = loaded.data;
  if (usage.error) return { error: usage.error };
  if (metrics.error) return { error: metrics.error };
  return { data: { query: { ...query, range: loaded.range }, loadedAt, usage: usage.data, metrics: metrics.data, resetCycles: loaded.resetCycles, resetCyclesError: loaded.error } };
};
export interface UpstreamMetricsData {
  query: UpstreamMetricsQuery;
  loadedAt: number;
  usage: UsageOverviewResponse;
  metrics: NonNullable<Awaited<ReturnType<typeof loadUpstreamMetrics>>['data']>;
  resetCycles: ResetCycleHistory | null;
  resetCyclesError: GlobalError | null;
}

export function UpstreamMetricsRow({ data, immediateCollapse, record, busy, currentUserId, onQueryChange, onRangeEditingChange }: {
  data: UpstreamMetricsData | null;
  immediateCollapse: boolean;
  record: UpstreamRecord;
  busy: boolean;
  currentUserId: string;
  onQueryChange: (next: UpstreamMetricsQuery) => void;
  onRangeEditingChange: (editing: boolean) => void;
}) {
  const [previous, setPrevious] = useState(data);
  const [resident, setResident] = useState(data);
  if (previous !== data || (immediateCollapse && resident !== null)) {
    setPrevious(data);
    if (immediateCollapse) setResident(null);
    else if (data !== null) setResident(data);
  }
  return <TableExpansionRow columns={6} open={data !== null} onCollapsed={() => setResident(null)}>
    {resident !== null && <UpstreamMetricsPanel busy={busy} currentUserId={currentUserId} data={resident} record={record}
      onQueryChange={onQueryChange} onRangeEditingChange={onRangeEditingChange} />}
  </TableExpansionRow>;
}

function UpstreamMetricsPanel({ data, record, busy, currentUserId, onQueryChange, onRangeEditingChange }: {
  data: UpstreamMetricsData;
  record: UpstreamRecord;
  busy: boolean;
  currentUserId: string;
  onQueryChange: (next: UpstreamMetricsQuery) => void;
  onRangeEditingChange: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const registration = useUpstreamWebRegistration(record.kind);
  const { query, loadedAt } = data;
  const identityContext = { currentUserId, fallbackGroup: 'model' as const, userDimensionAvailable: true };
  const preferences = useUserPreferences();
  const [metric, setMetric] = useState<UsageMetric>('total');
  const [hidden, setHidden] = useState(new Set<string>());
  const [groupWas, setGroupWas] = useState(query.groupBy);
  if (groupWas !== query.groupBy) { setGroupWas(query.groupBy); setHidden(new Set()); }
  const upstreams = useMemo(() => [record], [record]);
  const dimensions = useMemo(() => usageDimensions({ usage: data.usage, upstreams, currentUserId, t })
    .filter(dimension => dimension.key !== 'upstream'), [currentUserId, data.usage, t, upstreams]);
  const chart = useMemo(() => {
    return {
      ...buildUpstreamMetricsChart(
        resolveUpstreamMetricDisplays(record, data.metrics.records, t, { quotaDisplay: preferences.quotaDisplay }, registration),
        record,
      ), title: t('monitoring.upstreams.tabs.metrics'),
    };
  }, [data.metrics, preferences.quotaDisplay, record, registration, t]);
  return <LinkedChartHoverProvider><div className={`${PANEL_INSET_CLASS} ${PANEL_STACK_CLASS} min-w-0`} id={`upstream-metrics-${encodeURIComponent(record.id)}`}>
    <CycleQuota range={query.range} quota={data.resetCycles?.quota} />
    <div className="flex items-end gap-3 min-w-0 flex-wrap">
      <UsageGrouping disabled={busy} dimensions={dimensions} groupBy={query.groupBy} onChange={groupBy => onQueryChange({ ...query, ...changeMonitoringGroupBy(query, groupBy, identityContext) })} />
      <MonitoringFilterFields disabled={busy} dimensions={dimensions} filters={query.filters} groupBy={query.groupBy}
        onFilterChange={(key, values) => onQueryChange({ ...query, ...changeMonitoringFilter(query, key, values, identityContext) })}
        selectedLabel={count => t('monitoring.usage.filters.selected', { count })} />
      <MonitoringTimeRange addressOf={null} ariaLabel={t('monitoring.usage.range.label')} disabled={busy} loadedAt={loadedAt}
        onChange={range => onQueryChange({ ...query, range })} onEditingChange={onRangeEditingChange} range={query.range} resetCycles={data.resetCycles} />
    </div>
    <TokenUsageCharts usage={data.usage} dimensions={dimensions} upstreams={upstreams} groupBy={query.groupBy} range={query.range} loadedAt={loadedAt}
      metric={metric} onMetricChange={setMetric} hidden={hidden} onHiddenChange={setHidden} title={t('monitoring.upstreams.tabs.usage')} />
    <UpstreamMetricsChartSection key={record.id} chart={chart} start={data.metrics.start} end={Math.min(data.metrics.end, loadedAt)} />
  </div></LinkedChartHoverProvider>;
}
