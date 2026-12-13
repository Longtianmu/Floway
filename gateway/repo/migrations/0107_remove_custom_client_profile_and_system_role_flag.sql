-- Restore Custom defaults for cached models that inherited the removed profile.
-- Manual model overrides take precedence over upstream overrides, then defaults.
WITH custom_defaults(flag, enabled) AS (
  VALUES ('rewrite-disallowed-mid-conv-system-to-user', 0), ('strip-billing-attribution', 1)
),
profile_models AS MATERIALIZED (
  SELECT model.rowid AS model_rowid, model.model_json, upstream.flag_overrides,
    (
      SELECT manual.config_json
      FROM upstream_manual_models manual
      WHERE model.source = 'manual'
        AND manual.upstream_id = model.upstream_id
        AND manual.upstream_model_id = model.upstream_model_id
        AND manual.public_model_id = model.model_id
        AND manual.kind = model.kind
      ORDER BY manual.position
      LIMIT 1
    ) AS manual_config
  FROM upstream_models model
  JOIN upstreams upstream ON upstream.id = model.upstream_id
  WHERE upstream.kind = 'custom' AND json_extract(upstream.config_json, '$.clientProfile') = 'claude-code'
)
UPDATE upstream_models
SET model_json = json_set(profile_models.model_json, '$.enabledFlags', json((
  SELECT json_group_array(flag ORDER BY flag)
  FROM (
    SELECT value AS flag
    FROM json_each(profile_models.model_json, '$.enabledFlags')
    WHERE value NOT IN (SELECT flag FROM custom_defaults)
    UNION ALL
    SELECT flag
    FROM custom_defaults
    WHERE COALESCE(
      json_extract(profile_models.manual_config, '$.flagOverrides.' || json_quote(flag)),
      json_extract(profile_models.flag_overrides, '$.' || json_quote(flag)),
      enabled
    ) = 1
  )
)))
FROM profile_models
WHERE upstream_models.rowid = profile_models.model_rowid;

UPDATE upstreams
SET config_json = json_remove(config_json, '$.clientProfile')
WHERE kind = 'custom' AND json_type(config_json, '$.clientProfile') IS NOT NULL;

UPDATE upstreams
SET flag_overrides = json_remove(flag_overrides, '$."rewrite-all-system-to-user"')
WHERE json_type(flag_overrides, '$."rewrite-all-system-to-user"') IS NOT NULL;

UPDATE upstream_manual_models
SET config_json = json_remove(config_json, '$.flagOverrides."rewrite-all-system-to-user"')
WHERE json_type(config_json, '$.flagOverrides."rewrite-all-system-to-user"') IS NOT NULL;

UPDATE upstream_models
SET model_json = json_set(model_json, '$.enabledFlags', json((
  SELECT json_group_array(value)
  FROM json_each(upstream_models.model_json, '$.enabledFlags')
  WHERE value != 'rewrite-all-system-to-user'
)))
WHERE EXISTS (
  SELECT 1 FROM json_each(upstream_models.model_json, '$.enabledFlags')
  WHERE value = 'rewrite-all-system-to-user'
);

UPDATE upstream_models
SET model_json = json_remove(model_json, '$.flagOverrides."rewrite-all-system-to-user"')
WHERE json_type(model_json, '$.flagOverrides."rewrite-all-system-to-user"') IS NOT NULL;
