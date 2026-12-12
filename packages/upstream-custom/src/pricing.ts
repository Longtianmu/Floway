import { modelPricing, tokenPricingEntry, type ModelPricing } from '@floway-dev/protocols/common';

// OpenAI's model list omits prices. Fast costs twice Standard, and requests
// above 272k input tokens use long-context rates throughout. Cache writes
// use the 30-minute rate supported by the generic write counter.
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// https://developers.openai.com/api/docs/pricing
const GPT_6_3_ASTRA = modelPricing(
  tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' }),
  tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' }, { serviceTier: 'priority' }),
  tokenPricingEntry({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
);

// A compatible host can charge its own rates for the same model ID.
// https://developers.openai.com/api/reference/resources/models/methods/list
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
export const directApiPricing = (baseUrl: string, id: string): ModelPricing | undefined =>
  id === 'gpt-6.3-astra' && new URL(baseUrl).origin === 'https://api.openai.com' ? GPT_6_3_ASTRA : undefined;
