import { isResetRange, type DashboardRange } from './dashboard-time';
import type { ResetCycleHistory } from './reset-cycles';
import { useTranslation } from '../../i18n/translation';
import { useLocale } from '@floway-dev/web-i18n';
import { formatUsd, formatUsdNumber, formatNumber } from '@floway-dev/web-lib';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text, Tooltip } = fluentComponents;
const unavailableReasons = {
  observations: 'monitoring.controls.resetCycle.quota.noObservations',
  prices: 'monitoring.controls.resetCycle.quota.noPrices',
  scope: 'monitoring.controls.resetCycle.quota.differentScope',
} as const;

export function CycleQuota({ range, quota }: { range: DashboardRange; quota?: ResetCycleHistory['quota'] }) {
  const { t } = useTranslation();
  const locale = useLocale();
  if (!isResetRange(range)) return null;

  let text: string;
  let hint: string;
  if (quota?.kind === 'estimated') {
    text = t('monitoring.controls.resetCycle.quota.estimated', { amount: formatUsd(quota.usd) });
    hint = t('monitoring.controls.resetCycle.quota.estimateHint');
  } else if (quota?.kind === 'reported') {
    const amount = quota.unit === 'usd' ? formatUsdNumber(quota.amount, locale)
      : quota.unit === 'credits' ? t('monitoring.controls.resetCycle.quota.credits', { count: quota.amount })
        : formatNumber(quota.amount, locale);
    text = t('monitoring.controls.resetCycle.quota.reported', { amount });
    hint = t('monitoring.controls.resetCycle.quota.reportedHint');
  } else {
    text = t('monitoring.controls.resetCycle.quota.unavailable');
    hint = t(unavailableReasons[quota?.reason ?? 'observations']);
  }

  return <div className="min-w-0 max-w-full justify-self-end text-right">
    <Tooltip content={hint} relationship="description">
      <Text className="text-fui-fg2 tabular-nums winui-focus-rect [overflow-wrap:anywhere]" role="note" size={200} tabIndex={0}>{text}</Text>
    </Tooltip>
  </div>;
}
