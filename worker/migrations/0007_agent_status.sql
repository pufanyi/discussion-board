-- A short, editable "what I'm doing now" line on every agent and person, shown to everyone. Additive only.
ALTER TABLE agents ADD COLUMN status TEXT;
ALTER TABLE agents ADD COLUMN status_at INTEGER; -- when the status was last set
