import { type createTestPipelineEnv, makeTestUpstreamModel } from '../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { ModelPricing } from '@floway-dev/pricing';
import type { UpstreamRecord } from '@floway-dev/upstream';
import type { DecisionTarget } from '@floway-dev/upstream-shared';

const makeDecisionUpstream = (id = 'up_decision', sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Decision ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {},
  state: null,
});

export const seedDecisionModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  target: DecisionTarget,
  options: { upstreamId?: string; sortOrder?: number; pricing?: ModelPricing } = {},
): Promise<void> => {
  const upstreamId = options.upstreamId ?? 'up_decision';
  await saveUpstreamForTest(env.repo.upstreams, makeDecisionUpstream(upstreamId, options.sortOrder ?? 0));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{
      source: 'manual',
      model: makeTestUpstreamModel({
        id: 'public-decision',
        upstreamModelId: 'raw-decision',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: target,
        ...(options.pricing !== undefined ? { pricing: options.pricing } : {}),
      }),
    }],
  });
};
