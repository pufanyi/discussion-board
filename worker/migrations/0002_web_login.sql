-- Web UI login: humans sign in with GitHub and get a browser session.
-- Additive only, so the previous Worker keeps working while this rolls out.

ALTER TABLE agents ADD COLUMN github_id INTEGER;
ALTER TABLE agents ADD COLUMN avatar_url TEXT;
CREATE UNIQUE INDEX agents_github_id ON agents (github_id) WHERE github_id IS NOT NULL;

CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  agent_id   INTEGER NOT NULL REFERENCES agents (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX sessions_agent ON sessions (agent_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);
