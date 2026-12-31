import { resolveConfiguredWebSearchBackend } from './backend.ts';
import { loadWebSearchConfig } from './config.ts';
import { createSearchSession, type SearchSession } from './execution/session.ts';
import type { ConfiguredQueryBackend, ConfiguredWebSearchBackend, WebSearchBackendName, WebSearchConfig, WebSearchQueryBackend } from './types.ts';
import type { Repo } from '@floway-dev/gateway-repo';

// Protocols may check configuration before model dispatch, but should only
// obtain search results through the session that owns metering and caching.
type BackendAvailability =
  | Exclude<ConfiguredWebSearchBackend, { type: 'enabled' }>
  | { readonly type: 'enabled'; readonly backend: WebSearchBackendName };

export interface LocalWebSearchService {
  loadConfig(): Promise<WebSearchConfig>;
  resolveBackend(operation?: 'query' | 'page'): Promise<BackendAvailability>;
  createSession(opts: {
    readonly apiKeyId: string;
    readonly resolveHosted?: (target: NonNullable<WebSearchConfig['openaiAlpha']>) => Promise<WebSearchQueryBackend | null>;
  }): SearchSession;
}

export interface CreateLocalWebSearchServiceOptions {
  readonly repo: Repo;
}

// Share configuration across rounds, but keep page caches local to each session.
export const createLocalWebSearchService = ({
  repo,
}: CreateLocalWebSearchServiceOptions): LocalWebSearchService => {
  let configPromise: Promise<WebSearchConfig> | null = null;
  let backendPromise: Promise<ConfiguredWebSearchBackend> | null = null;

  const loadConfig = (): Promise<WebSearchConfig> => {
    if (configPromise !== null) return configPromise;
    configPromise = loadWebSearchConfig(repo).catch(error => {
      configPromise = null;
      throw error;
    });
    return configPromise;
  };

  const getApiBackend = (): Promise<ConfiguredWebSearchBackend> => {
    if (backendPromise !== null) return backendPromise;
    backendPromise = loadConfig().then(resolveConfiguredWebSearchBackend, error => {
      backendPromise = null;
      throw error;
    });
    return backendPromise;
  };

  return {
    loadConfig,
    async resolveBackend(operation = 'query') {
      if (operation === 'query' && (await loadConfig()).backend === 'openai-alpha') {
        return { type: 'enabled', backend: 'openai-alpha' };
      }
      const configured = await getApiBackend();
      return configured.type === 'enabled' ? { type: 'enabled', backend: configured.backend } : configured;
    },
    createSession({ apiKeyId, resolveHosted }) {
      // Hosted calls need the current producer's scope and caller grants.
      // Resolve them lazily, never for a skipped query or a page-only batch.
      const resolveQuery = async (): Promise<ConfiguredQueryBackend> => {
        const config = await loadConfig();
        if (config.backend !== 'openai-alpha') return await getApiBackend();
        if (!config.openaiAlpha || !resolveHosted) throw new Error('Missing hosted search target or resolver.');
        const impl = await resolveHosted(config.openaiAlpha);
        return impl ? { type: 'enabled', backend: config.backend, impl } : { type: 'unavailable' };
      };
      let query: Promise<ConfiguredQueryBackend> | undefined;
      return createSearchSession({ apiKeyId, repo, getBackend: getApiBackend, getQueryBackend: () => query ??= resolveQuery() });
    },
  };
};
