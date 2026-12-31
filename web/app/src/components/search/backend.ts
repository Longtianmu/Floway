import type { WebSearchBackendName } from '@floway-dev/gateway-contracts';

// Hosted searches appear in usage but have no API key in the picker.
export const SEARCH_BACKEND_LABEL_KEYS: Record<string, string> = {
  'disabled': 'search.backend.disabled',
  'tavily': 'search.backend.tavily',
  'microsoft-web-iq': 'search.backend.microsoftWebIq',
  'jina': 'search.backend.jina',
  'deepseek': 'search.backend.deepseek',
  'openai-alpha': 'search.backend.openaiAlpha',
} satisfies Record<'disabled' | WebSearchBackendName, string>;
