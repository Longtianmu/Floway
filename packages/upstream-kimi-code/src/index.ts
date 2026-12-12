import { KIMI_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { getKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import { readKimiCodeUpstreamState } from './state.ts';
import { resolveUpstreamMetricDisplay } from './upstream-metrics.ts';
import { readKimiCodeUsage } from './usage.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const kimiCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'kimi-code',
  defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt(record, { name, labels }) {
    if (name !== 'quota.used_percent') return null;
    const snapshot = readKimiCodeUpstreamState(record.state).usageProbe?.observation;
    return snapshot == null ? null : readKimiCodeUsage(snapshot.data).windows.find(window => window.id === labels.window)?.resetsAt ?? null;
  },
  pipelines: kimiCodePipelines,
  getModels: getKimiCodeModels,
  runScheduledTask: runKimiCodeScheduledTask,
};

upstreamRegistry.register(kimiCodeUpstreamRegistration);

export { pricingForKimiCodePublicModelId } from './pricing.ts';
export { parseKimiCodeUpstreamConfig, assertKimiCodeUpstreamRecord, kimiCodeStateSurvivesConfigChange, type KimiCodeUpstreamConfig } from './config.ts';
export { readKimiCodeUpstreamState, type KimiCodeUpstreamState } from './state.ts';
export { refreshKimiCodeUsageProbe, refreshKimiCodeAccountProbe } from './probe.ts';
