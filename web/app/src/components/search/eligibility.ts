import type { ControlPlaneModel, UpstreamRecord } from '../../api/types';
import { upstreamWebRegistry } from '../../upstreams';
import { modelSupportsTextChat } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';

// Both Alpha search routes require a text chat model on the selected upstream.
export const servesChatFor = (model: ControlPlaneModel, upstreamId: string) =>
  modelSupportsTextChat(model) && model.upstreams.some(binding => binding.id === upstreamId);

export const eligibleSearchUpstreams = (
  upstreams: readonly UpstreamRecord[],
  models: readonly ControlPlaneModel[],
  registrations: readonly AnyUpstreamWebRegistration[] = upstreamWebRegistry.list(),
) => {
  const searchableKinds = new Set(
    registrations
      .filter(registration => registration.supportsExternalWebSearch === true)
      .map(registration => registration.kind),
  );
  return upstreams.filter(upstream => upstream.enabled
    && searchableKinds.has(upstream.kind)
    && models.some(model => servesChatFor(model, upstream.id)));
};
