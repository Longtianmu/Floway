import { useEffect, useRef, useState } from 'react';

import type { ApiResult } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import { upstreamWebRegistry } from '../../upstreams';
import { localizeDisplay } from '../upstream-metrics/display-name';
import { isResetRange, type DashboardRange, type DashboardResetRange } from './dashboard-time';
import { loadResetPage, readMetricSeries, resetWindows, type ResetPage, type ResetWindow } from './reset-cycles';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';
import { numericDate, numericTime } from '@floway-dev/web-lib';
import { Dropdown, OutcomeMessageBar } from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { Button, Field, MenuItem, MenuItemRadio, MenuList, Option, Text } from '@floway-dev/web-winui';

interface Selection {
  window: ResetWindow;
  page: ResetPage;
}

type Draft = ApiResult<{ windows: ResetWindow[]; selection: Selection } | null>;

export const prepareResetPicker = async (
  upstreamId: string, range: DashboardRange, at: number, signal: AbortSignal,
): Promise<Draft> => {
  const series = await readMetricSeries(upstreamId, signal, at);
  if (series.error) return series;
  const windows = resetWindows(series.data);
  if (signal.aborted || !windows.length) return { data: null };
  const active = isResetRange(range) && range.upstreamId === upstreamId ? range : null;
  const key = active && upstreamMetricIdentityKey(active.metric);
  const window = windows.find(item => item.key === key) ?? windows[0]!;
  const end = active && window.key === key ? active.end : null;
  const result = await loadResetPage(upstreamId, window, at, end, signal);
  return result.error ? result : { data: { windows, selection: { window, page: result.data } } };
};

const dateTime = (ms: number, now: number) => {
  const date = new Date(ms);
  return `${numericDate(date, date.getFullYear() !== new Date(now).getFullYear())} ${numericTime(date)}`;
};

export function ResetCyclePicker({ upstreamId, loadedAt, draft, active, finish }: {
  upstreamId: string;
  loadedAt: number;
  draft: Draft;
  active: DashboardResetRange | null;
  finish: (next?: DashboardResetRange) => void;
}) {
  const { t } = useTranslation();
  const [selection, setSelection] = useState(draft.data?.selection);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const empty = <Text role="status">{t('monitoring.controls.cycle.empty')}</Text>;
  if (!draft.data || !selection || (draft.data.windows.length === 1 && !selection.page.starts.length)) {
    return <div className="grid gap-3 p-[var(--floway-panel-inset)]">
      {draft.error ? <OutcomeMessageBar>{draft.error.message}</OutcomeMessageBar> : empty}
      <Button autoFocus className="justify-self-end" onClick={() => finish()}>{t('ui.dismiss')}</Button>
    </div>;
  }

  const { windows } = draft.data;
  const { window, page } = selection;
  const load = async (next: ResetWindow, end: number | null) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    const result = await loadResetPage(upstreamId, next, loadedAt, end, controller.signal);
    if (controller.signal.aborted) return;
    setBusy(false);
    setError(result.error?.message);
    if (result.data) setSelection({ window: next, page: result.data });
  };
  const kind = window.rule.kind;
  const keys = new Set(upstreamWebRegistry.find(kind)?.metricLabelKeys ?? []);
  const names = windows.map(item => localizeDisplay(kind, item.display, t, keys).name);
  const label = (i: number) => {
    const name = names[i]!;
    if (names.indexOf(name) === names.lastIndexOf(name)) return name;
    const identity = windows[i]!.identity;
    return [name, identity.name, ...Object.values(identity.labels)].join(' / ');
  };
  const selected = active && upstreamMetricIdentityKey(active.metric) === window.key ? [String(active.start)] : [];
  return <>
    <div className="grid gap-2 p-[var(--floway-panel-inset)]">
      {windows.length === 1 ? <Text weight="semibold">{label(0)}</Text> : <Field label={t('monitoring.controls.cycle.window')}>
        <Dropdown button={{ autoFocus: true }} selectedOptions={[window.key]} value={label(windows.indexOf(window))}
          onOptionSelect={(_, data) => {
            const next = windows.find(item => item.key === data.optionValue);
            if (next && next !== window) void load(next, null);
          }}>
          {windows.map((item, i) => <Option key={item.key} value={item.key}>{label(i)}</Option>)}
        </Dropdown>
      </Field>}
      {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
      {!page.starts.length && empty}
    </div>
    <ScrollArea key={`${window.key}:${page.end}`} axes="vertical" noTabIndex>
      <MenuList aria-label={t('monitoring.controls.cycle.choose')} aria-busy={busy} checkedValues={{ cycle: selected }}>
        {page.end !== null && <MenuItem disabled={busy} onClick={() => void load(window, null)}>{t('monitoring.controls.cycle.latest')}</MenuItem>}
        {page.starts.map((start, index) => {
          const end = page.starts[index - 1] ?? page.end;
          const span = `${dateTime(start, loadedAt)} – ${dateTime(end ?? loadedAt, loadedAt)}`;
          const title = end === null ? t('monitoring.controls.cycle.current')
            : index === 1 && page.end === null ? t('monitoring.controls.cycle.previous') : null;
          return <MenuItemRadio key={start} name="cycle" value={String(start)} disabled={busy}
            subText={title ? span : undefined} onClick={() => finish({
              kind: 'reset-cycle', upstreamId, metric: window.identity, rule: window.rule, start, end,
            })}>{title ?? span}</MenuItemRadio>;
        })}
        {page.older && <MenuItem disabled={busy} onClick={() => void load(window, page.starts.at(-1)!)}>{t('monitoring.controls.cycle.older')}</MenuItem>}
      </MenuList>
    </ScrollArea>
  </>;
}
