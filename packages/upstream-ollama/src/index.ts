import { readOllamaAccountUsage } from './account-usage.ts';
import { OLLAMA_DEFAULT_FLAGS } from './defaults.ts';
import { getOllamaModels, projectOllamaManualModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { readOllamaUpstreamState } from './state.ts';
import { resolveUpstreamMetricDisplay } from './upstream-metrics.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const ollamaUpstreamRegistration: UpstreamRegistration = {
  kind: 'ollama',
  defaultFlags: OLLAMA_DEFAULT_FLAGS,
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt(record, { name, labels }) {
    const snapshot = readOllamaUpstreamState(record.state).usageProbe?.observation;
    if (snapshot == null) return null;
    const { included } = readOllamaAccountUsage(snapshot.data);
    if (included.kind === 'credits') return name === 'balance.usd' && labels.source === 'included' ? included.until : null;
    if (name !== 'quota.remaining_percent' || (labels.window !== 'session' && labels.window !== 'weekly')) return null;
    return included[labels.window].resetsAt;
  },
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  projectManualModels: projectOllamaManualModels,
  runScheduledTask: runOllamaScheduledTask,
};

upstreamRegistry.register(ollamaUpstreamRegistration);

export { projectOllamaManualModels } from './models.ts';
export {
  assertOllamaUpstreamRecord,
  parseOllamaUpstreamConfig,
  validateOllamaManualModels,
  type OllamaUpstreamConfig,
} from './config.ts';
export { pricingForOllamaModelId } from './pricing.ts';
export { readOllamaUpstreamState, type OllamaUpstreamState } from './state.ts';
export { isOllamaUsageEnabled, refreshOllamaUsageProbe } from './usage-probe.ts';
export { fetchOllamaAccount, refreshOllamaAccount } from './account-probe.ts';
