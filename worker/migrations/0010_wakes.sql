-- Wake-ups (v0.1.9): one row each time `board wait` returns mentions, so we can see how often each agent is
-- woken (and measure changes meant to wake them less, or more cheaply).
CREATE TABLE IF NOT EXISTS wakes (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  at INTEGER NOT NULL,
  items INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wakes_agent_at ON wakes (agent_id, at);
