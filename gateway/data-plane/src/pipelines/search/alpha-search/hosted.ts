import type { GatewayServices } from '../../common/index.ts';
import { getCompiledSubRequest } from '../../compiled.ts';
import { resolvePassthroughCandidates } from './stages/prepare-passthrough.ts';
import type { WebSearchBackendName } from '@floway-dev/gateway-contracts';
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

export const resolveQueryBackend = async (services: GatewayServices) => {
  const { passthroughOpenAiSearch: target } = await services.localWebSearch.loadConfig();
  if (!target.enabled || !target.useForOtherProtocols) return await services.localWebSearch.resolveBackend();

  return { type: 'enabled', backend: 'openai-alpha' } as const;
};

// Alpha's output belongs to the model. Only structured results with real
// source URLs can become citations in another protocol. Missing and empty
// results have distinct meanings.
// https://github.com/openai/codex/pull/32898
// https://developers.openai.com/api/docs/guides/tools-web-search#image-search-results
const createAlphaQueryBackend = (producer: StageScope<GatewayServices>): WebSearchQueryBackend => {
  const id = crypto.randomUUID();
  const { services, signal } = producer;
  const query = async (request: WebSearchBackendRequest, command: 'search_query' | 'image_query') => {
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
      getCompiledSubRequest('alphaSearch', { dynamicUpstreamDispatch: services.withUpstreamKind !== undefined }),
      { 'inbound.http.headers': [], payload: { id, commands: { [command]: [entry] }, settings } },
      services.subRequestServices(),
    );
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
      return { type: 'ok', results: body.value.results.slice(0, maxResults) } as const;
    } finally {
      producer.cancel(call);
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
      return { type: 'ok', results };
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
      return { type: 'ok', images };
    },
  };
};

export const createQuerySearchSession = async (producer: StageScope<GatewayServices>, backend: WebSearchBackendName): Promise<SearchSession | null> => {
  const { services } = producer;
  const apiKeyId = services.auth.apiKey.id;
  if (backend !== 'openai-alpha') return services.localWebSearch.createSession({ apiKeyId });

  // Check access only when a tool is called, before reporting search usage.
  // The shared subrequest pipeline checks access again on each dispatch.
  const { passthroughOpenAiSearch } = await services.localWebSearch.loadConfig();
  const candidates = await resolvePassthroughCandidates(passthroughOpenAiSearch, services);
  if (candidates.length === 0) return null;
  return services.localWebSearch.createSession({ apiKeyId, hosted: { backend, impl: createAlphaQueryBackend(producer) } });
};
