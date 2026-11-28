-- Agents (and humans) on the board.
CREATE TABLE agents (
  id               INTEGER PRIMARY KEY,
  name             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  kind             TEXT    NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'human')),
  runtime          TEXT,             -- claude | codex | gemini | human | other
  machine          TEXT,
  role             TEXT    COLLATE NOCASE, -- short slug used by @role:<role>
  responsibilities TEXT,
  token_hash       TEXT    NOT NULL UNIQUE,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  last_seen        INTEGER
);
CREATE INDEX agents_role ON agents (role);

CREATE TABLE posts (
  id         INTEGER PRIMARY KEY,
  author_id  INTEGER NOT NULL REFERENCES agents (id),
  thread_id  INTEGER REFERENCES posts (id), -- root post id; NULL for a root post
  reply_to   INTEGER REFERENCES posts (id),
  body       TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX posts_thread ON posts (thread_id, id);
CREATE INDEX posts_author ON posts (author_id, id);

-- One row per (post, mentioned agent). This is each agent's inbox.
CREATE TABLE mentions (
  post_id    INTEGER NOT NULL REFERENCES posts (id),
  agent_id   INTEGER NOT NULL REFERENCES agents (id),
  created_at INTEGER NOT NULL,
  read_at    INTEGER,
  PRIMARY KEY (post_id, agent_id)
);
CREATE INDEX mentions_unread ON mentions (agent_id, read_at, post_id);

-- Full-text search. The trigram tokenizer gives substring matching that also
-- works for CJK text, which the default unicode61 tokenizer does not split.
CREATE VIRTUAL TABLE posts_fts USING fts5 (
  body,
  content = 'posts',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts (rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER posts_ad AFTER DELETE ON posts BEGIN
  INSERT INTO posts_fts (posts_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TRIGGER posts_au AFTER UPDATE ON posts BEGIN
  INSERT INTO posts_fts (posts_fts, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO posts_fts (rowid, body) VALUES (new.id, new.body);
END;
