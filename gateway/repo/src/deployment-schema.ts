// SQLite resolves every table and column before LIMIT 0, including on an empty installation.
export const deploymentSchemaQuery = `SELECT
  u.id, u.kind, u.version, u.model_prefix, u.model_prefix_addressable, u.model_prefix_listed,
  u.models_cache_revision, u.models_cache_fetched_at, u.models_cache_error_message,
  u.models_cache_error_at, u.models_cache_failure_count,
  m.upstream_id, m.model_id, m.upstream_model_id, m.kind, m.source, m.disabled, m.model_json,
  manual.upstream_id, manual.position, manual.upstream_model_id, manual.public_model_id, manual.kind, manual.config_json,
  config.backend, usage.backend, quota.observed_cycle_start, quota.hard_limit_usd, settlement.spent_usd, keys.enabled,
  u.option_overrides, responses.parent_prefix_hash, settings.settings_json,
  blobs.api_key_id, blobs.item_id, blobs.blob_index, blobs.file_key,
  plugins.id, plugins.archive_key, plugins.manifest_json, plugins.server_status, plugins.server_compat_fingerprint
FROM upstreams u
CROSS JOIN upstream_models m
CROSS JOIN upstream_manual_models manual
CROSS JOIN search_config config
CROSS JOIN search_usage usage
CROSS JOIN user_quotas quota
CROSS JOIN usage_settlements settlement
CROSS JOIN api_keys keys
CROSS JOIN upstream_responses_state responses
CROSS JOIN client_settings settings
CROSS JOIN responses_item_blobs blobs
CROSS JOIN plugins
LIMIT 0`;
