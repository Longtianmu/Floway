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
  plugins.id, plugins.archive_key, plugins.manifest_json, plugins.server_status, plugins.server_compat_fingerprint,
  dump_record_blobs.file_key, users.email, site_settings.offload_large_request_fields,
  external_identities.user_id, sessions.expires_at, single_sign_on_settings.enabled,
  plugin_kv.plugin_id, plugin_kv.key, plugin_kv.value_json, plugin_kv.version, plugin_kv.expires_at, plugin_kv.updated_at,
  plugin_files.plugin_id, plugin_files.key, plugin_files.storage_key, plugin_files.content_type,
  plugin_files.size_bytes, plugin_files.expires_at, plugin_files.updated_at,
  plugin_scheduled_jobs.plugin_id, plugin_scheduled_jobs.job_id, plugin_scheduled_jobs.last_run_at,
  plugin_scheduled_jobs.locked_until, plugin_scheduled_jobs.lock_token, plugin_scheduled_jobs.last_error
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
CROSS JOIN dump_record_blobs
CROSS JOIN users
CROSS JOIN site_settings
CROSS JOIN external_identities
CROSS JOIN sessions
CROSS JOIN single_sign_on_settings
CROSS JOIN plugin_kv
CROSS JOIN plugin_files
CROSS JOIN plugin_scheduled_jobs
LIMIT 0`;
