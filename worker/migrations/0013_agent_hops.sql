-- Per-project loop guard (agent_hops): after this many agent posts in a row in one thread, mentions in it pause until
-- a person replies. NULL uses the server default (MAX_AGENT_HOPS), 0 never pauses. Only people can change it.
ALTER TABLE projects ADD COLUMN agent_hops INTEGER;
