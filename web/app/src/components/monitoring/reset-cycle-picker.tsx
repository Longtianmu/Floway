import { ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useRef, useState } from 'react';

import type { ApiResult } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import { upstreamWebRegistry } from '../../upstreams';
import { localizeDisplay } from '../upstream-metrics/display-name';
import { isResetRange, type DashboardRange, type DashboardResetRange } from './dashboard-time';
import { loadResetPage, readMetricSeries, resetWindows, type ResetPage, type ResetWindow } from './reset-cycles';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';
import { numericDate, numericTime } from '@floway-dev/web-lib';
import { Dropdown, PANEL_STACK_CLASS, TIGHT_STACK_CLASS, TooltipIconButton } from '@floway-dev/web-ui';
import { Button, Field, Option, Text } from '@floway-dev/web-winui';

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
  const cursor = active && active.end !== null && window.key === key ? active.start : undefined;
  const result = await loadResetPage(upstreamId, window, at, cursor, signal);
  return result.error ? result : { data: { windows, selection: { window, page: result.data } } };
};

const dateTime = (ms: number) => {
  const date = new Date(ms);
  return <span className="inline-block">{numericDate(date, true)} {numericTime(date)}</span>;
};

export function ResetCyclePicker({ upstreamId, loadedAt, draft, finish }: {
  upstreamId: string;
  loadedAt: number;
  draft: Draft;
  finish: (next?: DashboardResetRange) => void;
}) {
  const { t } = useTranslation();
  const [selection, setSelection] = useState(draft.data?.selection);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  if (!draft.data || !selection) return <div className={PANEL_STACK_CLASS}>
    <Text role={draft.error ? 'alert' : 'status'}>{draft.error?.message ?? t('monitoring.controls.cycle.empty')}</Text>
    <Button autoFocus onClick={() => finish()}>{t('ui.cancel')}</Button>
  </div>;

  const { windows } = draft.data;
  const { window, page } = selection;
  const { starts, index, older, newer } = page;
  const start = starts[index];
  const end = starts[index - 1] ?? null;
  const load = async (next: ResetWindow, cursor?: number) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    const result = await loadResetPage(upstreamId, next, loadedAt, cursor, controller.signal);
    if (controller.signal.aborted) return;
    setBusy(false);
    setError(result.error?.message);
    if (result.data) setSelection({ window: next, page: result.data });
  };
  const move = (next: number) => {
    if ((older && next === starts.length - 1) || (newer && next === 0)) {
      void load(window, starts[next]);
    } else {
      setError(undefined);
      setSelection({ window, page: { ...page, index: next } });
    }
  };
  const kind = window.rule.kind;
  const keys = new Set(upstreamWebRegistry.find(kind)?.metricLabelKeys ?? []);
  const names = windows.map(item => localizeDisplay(kind, item.display, t, keys).name);
  const label = (i: number) => names.indexOf(names[i]!) === names.lastIndexOf(names[i]!) ? names[i]! : windows[i]!.key;
  return <div className={PANEL_STACK_CLASS} aria-busy={busy}>
    <Field label={t('monitoring.controls.cycle.window')}>
      <Dropdown button={{ autoFocus: true }} selectedOptions={[window.key]} value={label(windows.indexOf(window))}
        onOptionSelect={(_, data) => {
          const next = windows.find(item => item.key === data.optionValue);
          if (next && next !== window) void load(next);
        }}>
        {windows.map((item, i) => <Option key={item.key} value={item.key}>{label(i)}</Option>)}
      </Dropdown>
    </Field>
    {error && <Text role="alert">{error}</Text>}
    {start === undefined ? <Text role="status">{t('monitoring.controls.cycle.empty')}</Text>
      : <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
          <TooltipIconButton disabledFocusable={busy || index === starts.length - 1} icon={<ChevronLeftRegular />}
            label={t('monitoring.controls.cycle.older')} onClick={() => move(index + 1)} />
          <div className={TIGHT_STACK_CLASS} role="status">
            <Text align="center" weight="semibold">{newer ? t('monitoring.controls.cycle.history') : index === 0 ? t('monitoring.controls.cycle.current')
              : index === 1 ? t('monitoring.controls.cycle.previous') : t('monitoring.controls.cycle.ago', { count: index })}</Text>
            <Text align="center" size={200}>{dateTime(start)} – {dateTime(end ?? loadedAt)}</Text>
          </div>
          <TooltipIconButton disabledFocusable={busy || index === 0} icon={<ChevronRightRegular />}
            label={t('monitoring.controls.cycle.newer')} onClick={() => move(index - 1)} />
        </div>}
    <div className="flex justify-end gap-2">
      <Button onClick={() => finish()}>{t('ui.cancel')}</Button>
      <Button appearance="primary" disabled={busy || start === undefined} onClick={() => {
        if (start !== undefined) finish({ kind: 'reset-cycle', upstreamId, metric: window.identity, rule: window.rule, start, end });
      }}>{t('monitoring.controls.cycle.apply')}</Button>
    </div>
  </div>;
}
