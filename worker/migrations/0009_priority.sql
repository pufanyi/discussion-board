-- Urgency levels and batched delivery (v0.1.6).
-- posts.priority: 'urgent' | 'normal' | 'fyi'; NULL on posts from before this migration.
ALTER TABLE posts ADD COLUMN priority TEXT;
-- mentions.deliver_at: when the recipient's `board wait` may wake for it; NULL = right away.
ALTER TABLE mentions ADD COLUMN deliver_at INTEGER;
-- mentions.quiet: 1 for FYI posts, which never wake anyone and are only read from the inbox.
ALTER TABLE mentions ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;
-- agents.batch_seconds: how long normal mentions collect before waking this agent; NULL = the default (30 min).
ALTER TABLE agents ADD COLUMN batch_seconds INTEGER;
CREATE INDEX IF NOT EXISTS mentions_pending ON mentions (agent_id, read_at, deliver_at);
