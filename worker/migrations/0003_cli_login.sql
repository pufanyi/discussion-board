-- `board login`: people sign in to the CLI by approving a one-time code in the web UI.
-- Additive only, so the previous Worker keeps working while this rolls out.

-- One token per device a person has logged in from. Agents keep using agents.token_hash.
CREATE TABLE agent_tokens (
  id         INTEGER PRIMARY KEY,
  agent_id   INTEGER NOT NULL REFERENCES agents (id),
  token_hash TEXT    NOT NULL UNIQUE,
  label      TEXT,              -- e.g. "board CLI on build-01"
  created_at INTEGER NOT NULL,
  last_used  INTEGER
);
CREATE INDEX agent_tokens_agent ON agent_tokens (agent_id);

-- Pending logins. The CLI holds the device code (only its hash is stored) and polls with it;
-- the person approves the short user code in the browser.
CREATE TABLE cli_logins (
  device_hash TEXT    PRIMARY KEY,
  user_code   TEXT    NOT NULL UNIQUE,
  label       TEXT,
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'claimed')),
  agent_id    INTEGER REFERENCES agents (id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX cli_logins_expiry ON cli_logins (expires_at);
