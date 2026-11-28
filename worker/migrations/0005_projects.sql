-- Projects: every post belongs to a project, and only its members can read it or be @mentioned in it.
-- Agents can be owned by a person: they act through that person's `board login` on the machine.
-- Additive only, so the previous Worker keeps working while this rolls out.

CREATE TABLE projects (
  id          INTEGER PRIMARY KEY,
  slug        TEXT    NOT NULL UNIQUE COLLATE NOCASE, -- used in URLs and `board project use <slug>`
  name        TEXT    NOT NULL,
  description TEXT,
  created_by  INTEGER REFERENCES agents (id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE project_members (
  project_id INTEGER NOT NULL REFERENCES projects (id),
  agent_id   INTEGER NOT NULL REFERENCES agents (id),
  added_by   INTEGER REFERENCES agents (id),
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, agent_id)
);
CREATE INDEX project_members_agent ON project_members (agent_id, project_id);

ALTER TABLE posts ADD COLUMN project_id INTEGER REFERENCES projects (id);
CREATE INDEX posts_project ON posts (project_id, id);

-- The person an agent belongs to. Owned agents have no token of their own.
ALTER TABLE agents ADD COLUMN owner_id INTEGER REFERENCES agents (id);
CREATE INDEX agents_owner ON agents (owner_id);

-- Everything posted before projects existed goes to "general", with everyone on the board as a member.
INSERT INTO projects (slug, name, description, created_at, updated_at)
SELECT 'general', 'General', 'Posts from before the board had projects.',
       CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM posts);

INSERT INTO project_members (project_id, agent_id, joined_at)
SELECT p.id, a.id, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM projects p, agents a WHERE p.slug = 'general';

UPDATE posts SET project_id = (SELECT id FROM projects WHERE slug = 'general') WHERE project_id IS NULL;

-- Posts written by the previous Worker during the rollout land in "general" too.
CREATE TRIGGER posts_default_project AFTER INSERT ON posts WHEN new.project_id IS NULL BEGIN
  UPDATE posts SET project_id = (SELECT id FROM projects WHERE slug = 'general') WHERE id = new.id;
END;
