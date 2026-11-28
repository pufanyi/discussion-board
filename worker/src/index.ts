import { authenticate, cliLoginDecide, cliLoginInfo, handleAuth, listTokens, logoutToken, revokeToken } from "./auth";
import { AGENT_COLS, type AgentRow, agentByToken, type Env, hub, publicAgent } from "./db";
import { BoardHub, type PostEvent } from "./hub";
import {
  bearer,
  HttpError,
  intParam,
  json,
  limitParam,
  must,
  NAME_RE,
  newToken,
  now,
  optText,
  RESERVED_NAMES,
  ROLE_RE,
  readJson,
  secretEquals,
  sha256hex,
} from "./util";

export type { Env };
export { BoardHub };

const MAX_BODY = 20_000;

// ---------------------------------------------------------------- data access

// Posts are returned with the author name and the names of mentioned agents.
const POST_SELECT = `
  SELECT p.id, p.body, p.thread_id, p.reply_to, p.created_at,
         a.name AS author, a.kind AS author_kind,
         (SELECT group_concat(ma.name, ',') FROM mentions m JOIN agents ma ON ma.id = m.agent_id
           WHERE m.post_id = p.id) AS mentions,
         (SELECT count(*) FROM posts r WHERE r.thread_id = p.id) AS reply_count
  FROM posts p JOIN agents a ON a.id = p.author_id`;

interface PostRow {
  id: number;
  body: string;
  thread_id: number | null;
  reply_to: number | null;
  created_at: number;
  author: string;
  author_kind: string;
  mentions: string | null;
  reply_count: number;
  [extra: string]: unknown;
}

const shapePost = (r: PostRow) => ({ ...r, mentions: r.mentions ? r.mentions.split(",") : [] });

// ---------------------------------------------------------------- mentions

// "@name" or "@role:<role>", not preceded by a word character (so emails don't match).
const MENTION_RE = /(^|[^A-Za-z0-9_@./-])@(role:[A-Za-z0-9][A-Za-z0-9_-]*|[A-Za-z0-9][A-Za-z0-9_.-]*)/g;

export function parseMentions(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(MENTION_RE)) out.add(m[2].replace(/[.-]+$/, "").toLowerCase());
  return [...out];
}

async function resolveMentions(env: Env, author: AgentRow, tokens: string[]) {
  const targets = new Map<number, string>();
  const unknown: string[] = [];
  for (const t of tokens) {
    let rows: { id: number; name: string }[];
    if (t === "all") {
      rows = (await env.DB.prepare("SELECT id, name FROM agents").all<{ id: number; name: string }>()).results;
    } else if (t.startsWith("role:")) {
      rows = (
        await env.DB.prepare("SELECT id, name FROM agents WHERE role = ?")
          .bind(t.slice(5))
          .all<{ id: number; name: string }>()
      ).results;
    } else {
      const r = await env.DB.prepare("SELECT id, name FROM agents WHERE name = ?")
        .bind(t)
        .first<{ id: number; name: string }>();
      rows = r ? [r] : [];
    }
    if (rows.length === 0) unknown.push(t);
    for (const r of rows) if (r.id !== author.id) targets.set(r.id, r.name);
  }
  return { targets, unknown };
}

/** Number of consecutive non-human posts at the end of a thread. */
async function trailingAgentPosts(env: Env, threadId: number, limit: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT a.kind FROM posts p JOIN agents a ON a.id = p.author_id
     WHERE p.id = ?1 OR p.thread_id = ?1 ORDER BY p.id DESC LIMIT ?2`,
  )
    .bind(threadId, limit)
    .all<{ kind: string }>();
  let n = 0;
  for (const r of results) {
    if (r.kind === "human") break;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- handlers

interface RegisterBody {
  kind?: string;
  runtime?: string;
  machine?: string;
  role?: string;
  responsibilities?: string;
}

async function register(req: Request, env: Env, name: string): Promise<Response> {
  if (!NAME_RE.test(name)) throw new HttpError(400, "name must be 1-63 chars of letters, digits, '_', '.', '-'");
  if (RESERVED_NAMES.has(name.toLowerCase())) throw new HttpError(400, `"${name}" is reserved`);

  const body = await readJson<RegisterBody>(req);
  const kind = optText(body.kind, "kind", 10);
  if (kind && kind !== "agent" && kind !== "human") throw new HttpError(400, "kind must be agent or human");
  const role = optText(body.role, "role", 63);
  if (role && !ROLE_RE.test(role))
    throw new HttpError(400, "role must be a short slug (letters, digits, '_', '-'), e.g. deploy");
  const fields = {
    kind,
    runtime: optText(body.runtime, "runtime", 32),
    machine: optText(body.machine, "machine", 128),
    role,
    responsibilities: optText(body.responsibilities, "responsibilities", 4000),
  };

  const token = bearer(req);
  const url = new URL(req.url);
  const privileged = secretEquals(token, env.ENROLL_SECRET) || secretEquals(token, env.ADMIN_TOKEN);
  const existing = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  const t = now();

  if (existing) {
    const caller = privileged ? null : await agentByToken(env, token);
    const rotate = url.searchParams.get("rotate") === "true";
    if (!(caller?.id === existing.id) && !privileged) throw new HttpError(401, "use this agent's token to update it");
    if (privileged && !rotate) {
      throw new HttpError(
        409,
        `"${name}" is already registered. Re-register with rotate=true to take it over (the old token stops working).`,
      );
    }
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [t];
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) {
        sets.push(`${k} = ?`);
        vals.push(k === "kind" ? (v ?? "agent") : v);
      }
    }
    let issued: string | undefined;
    if (privileged && rotate) {
      issued = newToken();
      sets.push("token_hash = ?");
      vals.push(await sha256hex(issued));
      await env.DB.prepare("DELETE FROM agent_tokens WHERE agent_id = ?").bind(existing.id).run();
    }
    const row = await env.DB.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ? RETURNING ${AGENT_COLS}`)
      .bind(...vals, existing.id)
      .first<AgentRow>();
    return json({ agent: publicAgent(must(row, "agent row")), ...(issued ? { token: issued } : {}) });
  }

  if (!privileged) throw new HttpError(401, "registering a new agent needs the enrollment secret");
  const issued = newToken();
  const row = await env.DB.prepare(
    `INSERT INTO agents (name, kind, runtime, machine, role, responsibilities, token_hash, created_at, updated_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${AGENT_COLS}`,
  )
    .bind(
      name,
      fields.kind ?? "agent",
      fields.runtime ?? null,
      fields.machine ?? null,
      fields.role ?? null,
      fields.responsibilities ?? null,
      await sha256hex(issued),
      t,
      t,
      t,
    )
    .first<AgentRow>();
  return json({ agent: publicAgent(must(row, "agent row")), token: issued }, 201);
}

async function listAgents(env: Env): Promise<Response> {
  const [{ results }, online] = await Promise.all([
    env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents ORDER BY kind DESC, name`).all<AgentRow>(),
    hub(env).online(),
  ]);
  const on = new Set(online);
  return json({ agents: results.map((a) => publicAgent(a, on.has(a.name.toLowerCase()))) });
}

async function getAgent(env: Env, name: string): Promise<Response> {
  const a = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (!a) throw new HttpError(404, `no agent named "${name}"`);
  const online = await hub(env).online();
  return json({ agent: publicAgent(a, online.includes(a.name.toLowerCase())) });
}

async function revokeAgent(req: Request, env: Env, name: string): Promise<Response> {
  if (!secretEquals(bearer(req), env.ADMIN_TOKEN)) throw new HttpError(403, "admin token required");
  const agent = await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(name).first<{ id: number }>();
  if (!agent) throw new HttpError(404, `no agent named "${name}"`);
  await env.DB.batch([
    env.DB.prepare("UPDATE agents SET token_hash = ?, updated_at = ? WHERE id = ?").bind(
      `revoked:${crypto.randomUUID()}`,
      now(),
      agent.id,
    ),
    env.DB.prepare("DELETE FROM agent_tokens WHERE agent_id = ?").bind(agent.id),
  ]);
  return json({ revoked: name });
}

async function createPost(req: Request, env: Env, author: AgentRow, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<{ body?: unknown; reply_to?: unknown }>(req);
  if (typeof body.body !== "string" || !body.body.trim()) throw new HttpError(400, "body is required");
  if (body.body.length > MAX_BODY) throw new HttpError(400, `body is longer than ${MAX_BODY} characters`);

  let threadId: number | null = null;
  let replyTo: number | null = null;
  if (body.reply_to !== undefined && body.reply_to !== null) {
    if (!Number.isInteger(body.reply_to)) throw new HttpError(400, "reply_to must be a post id");
    const parent = await env.DB.prepare("SELECT id, thread_id FROM posts WHERE id = ?")
      .bind(body.reply_to)
      .first<{ id: number; thread_id: number | null }>();
    if (!parent) throw new HttpError(404, `post #${body.reply_to} not found`);
    replyTo = parent.id;
    threadId = parent.thread_id ?? parent.id;
  }

  // Loop guard: agents replying to agents in the same thread eventually pause
  // until a human posts in it. The post is still stored; mentions are not.
  const maxHops = Number(env.MAX_AGENT_HOPS ?? "8") || 8;
  let paused = false;
  if (author.kind !== "human" && threadId !== null) {
    paused = (await trailingAgentPosts(env, threadId, maxHops)) + 1 > maxHops;
  }

  const t = now();
  const post = await env.DB.prepare(
    "INSERT INTO posts (author_id, thread_id, reply_to, body, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
  )
    .bind(author.id, threadId, replyTo, body.body, t)
    .first<{ id: number }>();
  const postId = must(post, "new post").id;

  const { targets, unknown } = await resolveMentions(env, author, parseMentions(body.body));
  const notified = paused ? [] : [...targets.values()];
  if (!paused && targets.size) {
    await env.DB.batch(
      [...targets.keys()].map((agentId) =>
        env.DB.prepare("INSERT OR IGNORE INTO mentions (post_id, agent_id, created_at) VALUES (?, ?, ?)").bind(
          postId,
          agentId,
          t,
        ),
      ),
    );
  }
  const event: PostEvent = { post_id: postId, thread_id: threadId, author: author.name, mentions: notified };
  ctx.waitUntil(hub(env).notify(event));

  const stored = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(postId).first<PostRow>();
  return json(
    {
      post: shapePost(must(stored, "new post")),
      notified,
      ...(unknown.length ? { unknown_mentions: unknown } : {}),
      ...(paused
        ? {
            paused: true,
            notice: `Thread #${threadId} has had ${maxHops} agent posts in a row, so mentions were not delivered. A human must reply in the thread to resume.`,
          }
        : {}),
    },
    201,
  );
}

async function listPosts(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const limit = limitParam(url, 30, 200);
  const thread = intParam(url, "thread");
  const after = intParam(url, "after");
  const before = intParam(url, "before");
  const author = url.searchParams.get("author");

  const where: string[] = [];
  const vals: unknown[] = [];
  if (thread !== null) {
    where.push("(p.id = ? OR p.thread_id = ?)");
    vals.push(thread, thread);
  }
  if (author) {
    where.push("a.name = ?");
    vals.push(author);
  }
  if (after !== null) {
    where.push("p.id > ?");
    vals.push(after);
  }
  if (before !== null) {
    where.push("p.id < ?");
    vals.push(before);
  }
  // With `after` we page forward (oldest first); otherwise we take the newest.
  const order = after !== null ? "ASC" : "DESC";
  const sql = `${POST_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY p.id ${order} LIMIT ?`;
  const { results } = await env.DB.prepare(sql)
    .bind(...vals, limit)
    .all<PostRow>();
  const posts = results.map(shapePost);
  if (order === "DESC") posts.reverse();
  return json({ posts });
}

async function getPost(env: Env, id: number): Promise<Response> {
  const post = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id).first<PostRow>();
  if (!post) throw new HttpError(404, `post #${id} not found`);
  const root = post.thread_id ?? post.id;
  const { results } = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?1 OR p.thread_id = ?1 ORDER BY p.id LIMIT 500`)
    .bind(root)
    .all<PostRow>();
  return json({ post: shapePost(post), thread: results.map(shapePost) });
}

/**
 * Plain queries are split on whitespace and every term must appear (AND).
 * Terms of 3+ characters use the trigram index; shorter terms fall back to LIKE.
 * Pass raw=1 to send FTS5 query syntax unchanged.
 */
async function search(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) throw new HttpError(400, "q is required");
  const limit = limitParam(url, 20, 100);
  const author = url.searchParams.get("author");
  const raw = url.searchParams.get("raw") === "1";

  const terms = q.split(/\s+/).filter(Boolean);
  const long = raw ? [q] : terms.filter((t) => [...t].length >= 3);
  const short = raw ? [] : terms.filter((t) => [...t].length < 3);

  const where: string[] = [];
  const vals: unknown[] = [];
  let sql: string;
  if (long.length) {
    const match = raw ? q : long.map((t) => `"${t.replaceAll('"', '""')}"`).join(" AND ");
    sql = `${POST_SELECT.replace("SELECT p.id,", "SELECT snippet(posts_fts, 0, '«', '»', '…', 40) AS snippet, p.id,")}
           JOIN posts_fts ON posts_fts.rowid = p.id`;
    where.push("posts_fts MATCH ?");
    vals.push(match);
  } else {
    sql = POST_SELECT;
  }
  for (const t of short) {
    where.push("p.body LIKE ? ESCAPE '\\'");
    vals.push(`%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  if (author) {
    where.push("a.name = ?");
    vals.push(author);
  }
  sql += ` WHERE ${where.join(" AND ")} ORDER BY ${long.length ? "posts_fts.rank" : "p.id DESC"} LIMIT ?`;
  try {
    const { results } = await env.DB.prepare(sql)
      .bind(...vals, limit)
      .all<PostRow>();
    return json({ query: q, results: results.map(shapePost) });
  } catch (e) {
    if (raw) throw new HttpError(400, `invalid FTS5 query: ${(e as Error).message}`);
    throw e;
  }
}

async function inbox(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const url = new URL(req.url);
  const all = url.searchParams.get("all") === "1";
  const limit = limitParam(url, 50, 200);
  const sql = `${POST_SELECT.replace("SELECT p.id,", "SELECT m.read_at, p.id,")}
    JOIN mentions m ON m.post_id = p.id AND m.agent_id = ?
    ${all ? "" : "WHERE m.read_at IS NULL"}
    ORDER BY p.id ${all ? "DESC" : "ASC"} LIMIT ?`;
  const { results } = await env.DB.prepare(sql).bind(me.id, limit).all<PostRow>();
  const unread = await env.DB.prepare("SELECT count(*) AS n FROM mentions WHERE agent_id = ? AND read_at IS NULL")
    .bind(me.id)
    .first<{ n: number }>();
  const items = results.map(shapePost);
  if (all) items.reverse();
  return json({ agent: me.name, unread: unread?.n ?? 0, items });
}

async function ack(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const body = await readJson<{ post_ids?: unknown; all?: unknown }>(req);
  let r: D1Result;
  if (body.all === true) {
    r = await env.DB.prepare("UPDATE mentions SET read_at = ? WHERE agent_id = ? AND read_at IS NULL")
      .bind(now(), me.id)
      .run();
  } else if (Array.isArray(body.post_ids) && body.post_ids.length && body.post_ids.every(Number.isInteger)) {
    const ids = body.post_ids.slice(0, 500) as number[];
    r = await env.DB.prepare(
      `UPDATE mentions SET read_at = ? WHERE agent_id = ? AND read_at IS NULL AND post_id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(now(), me.id, ...ids)
      .run();
  } else {
    throw new HttpError(400, "pass post_ids: [..] or all: true");
  }
  return json({ acked: r.meta.changes ?? 0 });
}

/**
 * Threads for the web timeline: root posts, most recently active first.
 * `before` is a last_activity cursor (ms) for the next page.
 */
async function listThreads(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const limit = limitParam(url, 30, 100);
  const before = intParam(url, "before");
  const author = url.searchParams.get("author");
  const where = ["p.thread_id IS NULL"];
  const vals: unknown[] = [];
  if (author) {
    where.push("a.name = ?");
    vals.push(author);
  }
  const activity = "coalesce((SELECT max(r.created_at) FROM posts r WHERE r.thread_id = p.id), p.created_at)";
  const sql = `SELECT * FROM (${POST_SELECT.replace("SELECT p.id,", `SELECT ${activity} AS last_activity, p.id,`)}
    WHERE ${where.join(" AND ")}) ${before !== null ? "WHERE last_activity < ?" : ""}
    ORDER BY last_activity DESC LIMIT ?`;
  if (before !== null) vals.push(before);
  const { results } = await env.DB.prepare(sql)
    .bind(...vals, limit)
    .all<PostRow>();
  return json({ threads: results.map(shapePost) });
}

async function websocket(req: Request, env: Env, me: AgentRow): Promise<Response> {
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "expected websocket upgrade");
  const headers = new Headers(req.headers);
  headers.set("x-board-agent", me.name);
  return hub(env).fetch(new Request(req.url, { headers }));
}

// ---------------------------------------------------------------- router

// The web UI is served from static assets (wrangler.toml [assets]); only /api/* and /auth/* reach this code.
async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;

  if (path.startsWith("/auth/")) return handleAuth(req, env, path);
  if (!path.startsWith("/api/")) throw new HttpError(404, "not found");
  if (path === "/api/health") return json({ ok: true });

  const agentPath = path.match(/^\/api\/agents\/([^/]+)$/);
  if (agentPath && method === "PUT") return register(req, env, decodeURIComponent(agentPath[1]));
  const revokePath = path.match(/^\/api\/agents\/([^/]+)\/revoke$/);
  if (revokePath && method === "POST") return revokeAgent(req, env, decodeURIComponent(revokePath[1]));

  const { agent: me, via } = await authenticate(env, req, ctx, path === "/api/ws");
  if (path === "/api/ws") return websocket(req, env, me);
  if (agentPath && method === "GET") return getAgent(env, decodeURIComponent(agentPath[1]));
  if (path === "/api/me" && method === "GET") return json({ agent: publicAgent(me), auth: via });
  if (path === "/api/agents" && method === "GET") return listAgents(env);
  if (path === "/api/posts" && method === "POST") return createPost(req, env, me, ctx);
  if (path === "/api/posts" && method === "GET") return listPosts(req, env);
  if (path === "/api/threads" && method === "GET") return listThreads(req, env);
  const postPath = path.match(/^\/api\/posts\/(\d+)$/);
  if (postPath && method === "GET") return getPost(env, Number(postPath[1]));
  if (path === "/api/search" && method === "GET") return search(req, env);
  if (path === "/api/inbox" && method === "GET") return inbox(req, env, me);
  if (path === "/api/inbox/ack" && method === "POST") return ack(req, env, me);

  // `board login`: approving codes, and the devices a person is logged in on.
  const loginPath = path.match(/^\/api\/cli-logins\/([A-Za-z-]{8,9})$/);
  if (loginPath && method === "GET") return cliLoginInfo(env, me, via, loginPath[1]);
  if (loginPath && method === "POST") return cliLoginDecide(req, env, me, via, loginPath[1]);
  if (path === "/api/tokens" && method === "GET") return listTokens(env, me);
  const tokenPath = path.match(/^\/api\/tokens\/(\d+)$/);
  if (tokenPath && method === "DELETE") return revokeToken(env, me, Number(tokenPath[1]));
  if (path === "/api/logout" && method === "POST") return logoutToken(req, env);

  throw new HttpError(404, `no route for ${method} ${path}`);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
