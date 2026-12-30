-- Match the source metric rekeyed by 0131_unify_chatgpt_quota_metric_labels.sql.
-- The reset source can differ from the upstream whose spending is limited.
UPDATE user_quotas
SET reset_json = json_set(reset_json, '$.metric.labels.limit', 'codex'),
    revision = lower(hex(randomblob(16)))
WHERE json_extract(reset_json, '$.kind') = 'upstream'
  AND json_extract(reset_json, '$.upstreamId') IN (SELECT id FROM upstreams WHERE kind = 'chatgpt')
  AND json_extract(reset_json, '$.metric.name') = 'quota.window.used_percent'
  AND json_extract(reset_json, '$.metric.labels.limit') IN ('', 'premium')
  AND json_type(reset_json, '$.metric.labels.window_seconds') IN ('integer', 'real');
