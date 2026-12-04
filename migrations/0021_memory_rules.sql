-- Standing reader boundaries, separate from story facts.
--
-- A fact answers "what is true in the world"; a rule answers "what must the narrator never
-- do again". The difference matters: a fact about a habit can stay true historically while
-- the reader has retired the habit. Facts already have `superseded`, but that word means
-- "this is no longer a true statement", not "this is no longer wanted". Rules are always
-- injected and can suppress facts, events, messages and summaries that mention their terms.
--
-- `terms` is a JSON array of case-insensitive substrings used for suppression. A rule with
-- no terms is still injected; it simply does not filter anything.
CREATE TABLE rules (
  id            TEXT PRIMARY KEY,
  chat_id       TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  text          TEXT NOT NULL,
  terms         TEXT NOT NULL DEFAULT '[]',
  source        TEXT NOT NULL DEFAULT 'manual'
                CHECK (source IN ('manual', 'extracted', 'diagnose')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  created_at_seq INTEGER NOT NULL DEFAULT 0,
  edited_at     INTEGER
) STRICT;

CREATE INDEX idx_rules_chat ON rules(chat_id, active);
