import type { GatewayServices } from '../../common/index.ts';
import { resolveAlphaSearchCandidates } from './stages/prepare-passthrough.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  extractUrlHostname,
  isWebUrl,
  type SearchHit,
  type SearchImage,
  type SearchSession,
  type WebSearchBackendRequest,
  type WebSearchQueryBackend,
} from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/json-shared';
import type { StageScope } from '@floway-dev/pipeline';

const unavailable = (message: string) => ({ type: 'error', error: { code: 'unavailable', message } } as const);

// https://developers.openai.com/api/docs/guides/tools-web-search#domain-filtering
const MAX_DOMAIN_HINTS = 100;

// Alpha's output belongs to the model. Only structured results with real
// source URLs can become citations in another protocol. Missing and empty
// results have distinct meanings.
// https://github.com/openai/codex/pull/32898
// https://developers.openai.com/api/docs/guides/tools-web-search#image-search-results
const createAlphaQueryBackend = async (
  producer: StageScope<GatewayServices>,
  candidates: readonly GatewayModelCandidate[],
  pending: Set<Promise<unknown>>,
): Promise<WebSearchQueryBackend> => {
  // The compiled route graph imports the local Alpha stage. Resolve this
  // dependency only when an authorized session actually needs the backend.
  const { getCompiledSubRequest } = await import('../../compiled.ts');
  const id = crypto.randomUUID();
  const { services, signal } = producer;
  const query = async (request: WebSearchBackendRequest, command: 'search_query' | 'image_query') => {
    request.signal?.throwIfAborted();
    signal.throwIfAborted();
    const { userLocation, recencyDays, maxResults } = request;
    // Large lists still apply in full to every returned URL in SearchSession.
    const allowedDomains = request.allowedDomains?.length && request.allowedDomains.length <= MAX_DOMAIN_HINTS ? request.allowedDomains : undefined;
    const blockedDomains = request.blockedDomains?.slice(0, MAX_DOMAIN_HINTS);
    const entry = { q: request.query, ...(recencyDays === undefined ? {} : { recency: recencyDays }) };
    const settings = {
      ...(allowedDomains || blockedDomains ? {
        filters: {
          ...(allowedDomains ? { allowed_domains: [...allowedDomains] } : {}),
          ...(blockedDomains ? { blocked_domains: [...blockedDomains] } : {}),
        },
      } : {}),
      ...(userLocation && !userLocation.coordinates ? { user_location: { type: 'approximate' as const, ...userLocation } } : {}),
      ...(command === 'image_query' && maxResults !== undefined ? { image_settings: { max_results: maxResults } } : {}),
      ...(request.indexOnly ? { external_web_access: false as const } : {}),
    };

    // One query per subrequest keeps attribution unambiguous and never sends
    // the caller's conversation or model to the search upstream.
    const call = producer.run(
      getCompiledSubRequest('hostedAlphaSearch', { dynamicUpstreamDispatch: services.withUpstreamKind !== undefined }),
      { candidates, 'inbound.http.headers': [], payload: { id, commands: { [command]: [entry] }, settings } },
      services.subRequestServices(),
    );
    pending.add(call);
    try {
      const { response } = await call;
      signal.throwIfAborted();
      if (!response.ok) {
        const { error } = response;
        if (error.kind === 'aborted') return unavailable('Search upstream request was cancelled.');
        if (error.kind === 'transport') return unavailable('Search upstream request failed.');
        if (error.head.status === 429) return { type: 'error', error: { code: 'too_many_requests' } } as const;
        return unavailable(`Search upstream returned HTTP ${error.head.status}.`);
      }
      const body = response.value.body;
      if (body.kind !== 'json' || !isJsonObject(body.value) || !Array.isArray(body.value.results)) {
        return unavailable('Search upstream did not return structured results.');
      }
      return { type: 'ok', results: body.value.results } as const;
    } finally {
      if (pending.delete(call)) producer.cancel(call);
    }
  };

  return {
    async search(request) {
      const response = await query(request, 'search_query');
      if (response.type === 'error') return response;
      const results: SearchHit[] = [];
      for (const item of response.results) {
        if (!isJsonObject(item) || item.type !== 'text_result' || !isWebUrl(item.url)) continue;
        // Observed Alpha metadata can lack a snippet. Never attach the
        // aggregate output to a particular source.
        // https://github.com/Menci/Floway/pull/175
        if (typeof item.snippet !== 'string' || !item.snippet.trim()) continue;
        results.push({
          url: item.url,
          title: typeof item.title === 'string' ? item.title : '',
          content: [{ type: 'text', text: item.snippet }],
        });
      }
      if (response.results.length && !results.length) return unavailable('Search upstream returned no usable text results.');
      return { type: 'ok', results: results.slice(0, request.maxResults) };
    },
    async searchImages(request) {
      const response = await query(request, 'image_query');
      if (response.type === 'error') return response;
      const images: SearchImage[] = [];
      for (const item of response.results) {
        if (!isJsonObject(item) || item.type !== 'image_result' || !isWebUrl(item.image_url) || !isWebUrl(item.source_website_url)) continue;
        const domain = extractUrlHostname(item.source_website_url);
        images.push({
          imageUrl: item.image_url, sourceUrl: item.source_website_url,
          ...(domain ? { domain } : {}),
          ...(typeof item.caption === 'string' ? { description: item.caption } : {}),
        });
      }
      if (response.results.length && !images.length) return unavailable('Search upstream returned no usable image results.');
      return { type: 'ok', images: images.slice(0, request.maxResults) };
    },
  };
};

export interface LocalSearchSession extends SearchSession {
  close(): void;
}

// Tool calls start while the model stream is still producing events. Its
// owner may exit before consuming the results, even without a disconnect.
export const createLocalSearchSession = (scope: StageScope<GatewayServices>): LocalSearchSession => {
  let pending: Set<Promise<unknown>> | undefined;
  const lifetime = new AbortController();
  const session = scope.services.localWebSearch.createSession({
    apiKeyId: scope.services.auth.apiKey.id,
    resolveHosted: async target => {
      const candidates = await resolveAlphaSearchCandidates(target, scope.services);
      if (candidates.length === 0 || lifetime.signal.aborted) return null;
      pending = new Set();
      return await createAlphaQueryBackend(scope, candidates, pending);
    },
  });
  return {
    execute: (request, signal) => session.execute(request, AbortSignal.any([signal, lifetime.signal])),
    close() {
      lifetime.abort();
      if (pending) {
        for (const call of pending) scope.cancel(call);
        pending.clear();
      }
    },
  };
};
