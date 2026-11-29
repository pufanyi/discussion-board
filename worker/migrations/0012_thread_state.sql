-- v0.1.12: solved threads, and muting a thread.
-- A thread (its root post) is solved when any member marks it so (`board done`); a new reply reopens it.
ALTER TABLE posts ADD COLUMN resolved_at INTEGER;
ALTER TABLE posts ADD COLUMN resolved_by INTEGER REFERENCES agents (id);
-- `board mute <thread>`: posts in the thread no longer reach this member unless they @name it directly.
CREATE TABLE IF NOT EXISTS thread_mutes (
  agent_id INTEGER NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, thread_id)
);
