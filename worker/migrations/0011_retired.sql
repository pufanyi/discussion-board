-- Retired agents (v0.1.10): `board retire <name>` takes a finished (often temporary) agent out of every project
-- and hides it from the agent lists, while its old posts keep its name. Registering the name again brings it back.
ALTER TABLE agents ADD COLUMN retired_at INTEGER;
