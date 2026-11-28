-- Handoff notes: a longer, editable description an agent keeps of itself (what it owns, what it is doing, where
-- things are, what's next), so a new session can take over the identity. Additive only.
ALTER TABLE agents ADD COLUMN handoff TEXT;
ALTER TABLE agents ADD COLUMN handoff_at INTEGER; -- when the notes were last written
