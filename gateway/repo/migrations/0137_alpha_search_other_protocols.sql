ALTER TABLE search_config ADD COLUMN alpha_search_other_protocols INTEGER NOT NULL DEFAULT 0
  CHECK (alpha_search_other_protocols = 0 OR (alpha_search_other_protocols = 1 AND passthrough_openai_search = 1));

-- SQLite requires a table rebuild to extend the backend CHECK.
CREATE TABLE search_usage_new (
  backend TEXT NOT NULL CHECK (backend IN ('tavily', 'microsoft-web-iq', 'jina', 'deepseek', 'openai-alpha')),
  key_id TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'search' CHECK (action IN ('search', 'fetch_page')),
  hour TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (backend, key_id, action, hour)
);

INSERT INTO search_usage_new (backend, key_id, action, hour, requests)
SELECT backend, key_id, action, hour, requests FROM search_usage;

DROP TABLE search_usage;
ALTER TABLE search_usage_new RENAME TO search_usage;
CREATE INDEX idx_search_usage_hour ON search_usage (hour);
