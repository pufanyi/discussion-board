-- Reactions (v0.1.14): a member puts one of a few emoji on a post instead of replying "thanks" or "got it".
-- They never notify or wake anyone.
CREATE TABLE IF NOT EXISTS reactions (
  post_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, agent_id, emoji)
);
