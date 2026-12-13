import type { Repo } from './types.ts';
import { createUpstreamMetricsRecorder } from './upstreams/metrics-recorder.ts';
import type { UpstreamRuntimeRepo } from '@floway-dev/upstream';

let _repo: Repo | null = null;

export function initRepo(repo: Repo): void {
  _repo = repo;
}

export function getRepo(): Repo {
  if (!_repo) throw new Error('Repo not initialized — call initRepo() first');
  return _repo;
}

export const createUpstreamRuntimeRepo = (repo: Repo): UpstreamRuntimeRepo => ({
  upstreams: repo.upstreams,
  recordUpstreamMetric: createUpstreamMetricsRecorder(repo),
});

export {
  normalizeDisabledPublicModelIds,
  parseDisabledPublicModelIdsWire,
} from './disabled-public-models.ts';
export { groupNameKey } from './group-names.ts';
export { gunzipBytes, gzipBytes } from './gzip.ts';
export { isModelsCacheDue, MODEL_CATALOG_REVISION } from './models-cache-contract.ts';
export { modelsRefreshRetryAt } from './models-refresh-backoff.ts';
export {
  assertSameStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,
} from './openai-responses/clone.ts';
export { hashOpenAIResponsesJson } from './openai-responses/hash.ts';
export {
  OPENAI_RESPONSES_REFRESH_GRANULARITY_MS,
  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
} from './openai-responses/retention.ts';
export {
  DIRECT_CONNECT_ID,
  DIRECT_FALLBACK_IDS,
  DIRECT_FETCH_ID,
  entryMatchesColo,
  isDirectFallbackId,
  normalizeProxyFallbackList,
} from './proxy-fallback-list.ts';
export { usageHourAt } from './quota-usage.ts';
export { SEED_ADMIN_USER_ID } from './seed-admin.ts';
export {
  generateServerSecret,
  parseServerSecret,
  serverSecretBytes,
} from './server-secret.ts';
export { SPILLED_FILE_STAGE_GRACE_MS } from './spilled-files-policy.ts';
export { SqlRepo } from './sql.ts';
export {
  type OverviewBucket,
  overviewBucketId,
  overviewBucketKey,
} from './telemetry/telemetry-bucket-sql.ts';
export type {
  ApiKey,
  BackoffRow,
  CatalogUpstreamRow,
  ClientSettingsRecord,
  ClientSettingsRepo,
  ExpirationDomain,
  ExpirationSweepCompletion,
  Group,
  ModelAliasesRepo,
  ModelAliasRecord,
  PerformanceSliceQuery,
  ProxyRecord,
  QuotaRevision,
  QuotaUsageWindow,
  Repo,
  ResolvedUpstreamModelMatch,
  ScheduledMaintenanceRepo,
  SiteSettings,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
  StoredOpenAIResponsesUpstreamLink,
  StoredUpstreamMeta,
  StoredUpstreamRecord,
  StoredUpstreamResponsesState,
  UpstreamCatalogFilter,
  UpstreamModelEntry,
  UpstreamModelsWritePayload,
  UpstreamResponsesStateBackend,
  UpstreamResponsesStateMatch,
  UpstreamResponsesStateRepo,
  UsageCharge,
  UsageSettlement,
  User,
  UserDirectory,
  UserPreferencesRepo,
  UserQuotasRepo,
} from './types.ts';
export { serializeStoredConfig, serializeStoredState } from './upstreams/json.ts';
export {
  normalizeUpstreamHue,
  parseUpstreamHue,
  parseUpstreamKind,
  UPSTREAM_HUE_DEGREES,
} from './upstreams/parse.ts';
export {
  chargeUserQuota,
  hasQuotaCapacity,
  quotaChargeForMetrics,
  quotaProgress,
  USER_QUOTA_CODE,
  USER_QUOTA_MESSAGE,
} from './user-quotas/accounting.ts';
export {
  currentQuota,
  metricDisplayResolverForKind,
  quotaResetDisplay,
  readQuotaPeriod,
  readUpstreamMetricResetAt,
} from './user-quotas/period.ts';
export {
  createQuotaSchema,
  quotaIdSchema,
  quotaPolicySchema,
  quotaRecordSchema,
  quotaResetSchema,
  type QuotaPolicy,
  type QuotaRecord,
  type QuotaReset,
} from './user-quotas/schema.ts';
