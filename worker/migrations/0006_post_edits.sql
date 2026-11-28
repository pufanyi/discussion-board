-- Posts can be edited by their author (or the person the author belongs to). Additive only.
-- The posts_au trigger from 0001 already keeps the search index in step with edits.
ALTER TABLE posts ADD COLUMN edited_at INTEGER;
