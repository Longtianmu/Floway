-- Rebuild the singleton to remove the opt-in column on older D1 databases (see 0067).
CREATE TABLE search_config_new (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  backend TEXT NOT NULL,
  tavily_api_key TEXT NOT NULL DEFAULT '',
  microsoft_web_iq_api_key TEXT NOT NULL DEFAULT '',
  jina_api_key TEXT NOT NULL DEFAULT '',
  deepseek_api_key TEXT NOT NULL DEFAULT '',
  passthrough_openai_search INTEGER NOT NULL DEFAULT 0 CHECK (passthrough_openai_search IN (0, 1)),
  alpha_search_upstream_id TEXT NOT NULL DEFAULT '',
  alpha_search_model TEXT NOT NULL DEFAULT '',
  openai_alpha_json TEXT,
  updated_at TEXT NOT NULL,
  CHECK (backend <> 'openai-alpha' OR openai_alpha_json IS NOT NULL)
);

-- Keep native passthrough unchanged. Only opted-in searches inherit its target
-- and retain the previous API backend for page reads.
INSERT INTO search_config_new (
  id, backend, tavily_api_key, microsoft_web_iq_api_key, jina_api_key, deepseek_api_key,
  passthrough_openai_search, alpha_search_upstream_id, alpha_search_model, openai_alpha_json, updated_at
)
SELECT
  id, CASE WHEN alpha_search_other_protocols = 1 THEN 'openai-alpha' ELSE backend END,
  tavily_api_key, microsoft_web_iq_api_key, jina_api_key, deepseek_api_key,
  passthrough_openai_search, alpha_search_upstream_id, alpha_search_model,
  CASE WHEN alpha_search_other_protocols = 1 THEN json_object(
    'upstreamId', alpha_search_upstream_id, 'model', alpha_search_model, 'pageBackend', backend
  ) END,
  updated_at
FROM search_config;

DROP TABLE search_config;
ALTER TABLE search_config_new RENAME TO search_config;
