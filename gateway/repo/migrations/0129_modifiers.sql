-- One revision covers the entire ordered chain, including disabled rules.
-- Only administrator-authored configuration belongs here. Request and
-- response text, previews, and per-turn replacement maps are transient.
CREATE TABLE modifier_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  modifiers_json TEXT NOT NULL
);

INSERT INTO modifier_config (id, revision, modifiers_json) VALUES (1, 0, '[]');
