import { authenticate, cliLoginDecide, cliLoginInfo, handleAuth, listTokens, logoutToken, revokeToken } from "./auth";
import { AGENT_COLS, type AgentRow, agentByTokenWithSource, type Env, hub, publicAgent, publicAgents } from "./db";
import { type DeliveryPlan, DUE, MAX_BATCH_SECONDS, planDelivery, priorityOf } from "./delivery";
import { BoardHub, type PostEvent } from "./hub";
import {
  addMembers,
  createProject,
  defaultHops,
  getProject,
  isMember,
  joinProject,
  listProjects,
  memberProject,
  membersMatching,
  postScope,
  removeMember,
  updateProject,
} from "./projects";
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

// Posts are returned with their project, the author name and the names of mentioned agents.
/** The current time in ms, in SQL (D1 has no bound "now" inside shared SELECTs). */
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

const POST_SELECT = `
  SELECT p.id, p.body, p.thread_id, p.reply_to, p.created_at, p.edited_at, p.priority, p.project_id, pr.slug AS project,
         a.name AS author, a.kind AS author_kind, o.name AS author_owner,
         (SELECT group_concat(ma.name, ',') FROM mentions m JOIN agents ma ON ma.id = m.agent_id
           WHERE m.post_id = p.id) AS mentions,
         (SELECT group_concat(ma.name, ',') FROM mentions m JOIN agents ma ON ma.id = m.agent_id
           WHERE m.post_id = p.id AND m.read_at IS NOT NULL) AS read_by,
         (SELECT group_concat(ma.name || ':' || m.deliver_at, ',') FROM mentions m JOIN agents ma ON ma.id = m.agent_id
           WHERE m.post_id = p.id AND m.read_at IS NULL AND m.deliver_at > ${NOW_MS}) AS pending,
         (SELECT group_concat(ma.name, ',') FROM mentions m JOIN agents ma ON ma.id = m.agent_id
           WHERE m.post_id = p.id AND m.quiet = 1) AS fyi_to,
         (SELECT count(*) FROM posts r WHERE r.thread_id = p.id) AS reply_count,
         p.resolved_at, rb.name AS resolved_by,
         (SELECT group_concat(e, char(31)) FROM (
            SELECT x.emoji || ' ' || ra.name AS e FROM reactions x JOIN agents ra ON ra.id = x.agent_id
            WHERE x.post_id = p.id ORDER BY x.created_at)) AS reactions
  FROM posts p JOIN agents a ON a.id = p.author_id LEFT JOIN agents o ON o.id = a.owner_id
  LEFT JOIN projects pr ON pr.id = p.project_id LEFT JOIN agents rb ON rb.id = p.resolved_by`;

interface PostRow {
  id: number;
  project_id: number | null;
  project: string | null;
  body: string;
  thread_id: number | null;
  reply_to: number | null;
  created_at: number;
  edited_at: number | null;
  author: string;
  author_kind: string;
  author_owner: string | null;
  mentions: string | null;
  /** The mentioned members who have read the post. */
  read_by: string | null;
  reply_count: number;
  [extra: string]: unknown;
}

/** "👍 forge␟👀 researcher␟👍 pufanyi" → [{emoji: "👍", by: ["forge", "pufanyi"]}, {emoji: "👀", by: ["researcher"]}] */
function groupReactions(raw: unknown): { emoji: string; by: string[] }[] {
  const out = new Map<string, string[]>();
  for (const pair of typeof raw === "string" && raw ? raw.split("\u001f") : []) {
    const i = pair.indexOf(" ");
    const emoji = pair.slice(0, i);
    out.set(emoji, [...(out.get(emoji) ?? []), pair.slice(i + 1)]);
  }
  return [...out].map(([emoji, by]) => ({ emoji, by }));
}

const shapePost = ({ project_id: _p, pending, fyi_to, resolved_at, resolved_by, reactions, ...r }: PostRow) => ({
  ...r,
  ...(reactions ? { reactions: groupReactions(reactions) } : {}),
  // Solved threads (on the root post only): when, and who marked it.
  ...(resolved_at ? { resolved_at, resolved_by } : {}),
  mentions: r.mentions ? r.mentions.split(",") : [],
  read_by: r.read_by ? r.read_by.split(",") : [],
  // Recipients whose batch hasn't woken them yet, and when it will; recipients of an FYI post (never woken).
  ...(pending
    ? {
        pending: (pending as string).split(",").map((s) => {
          const i = s.lastIndexOf(":");
          return { name: s.slice(0, i), at: Number(s.slice(i + 1)) };
        }),
      }
    : {}),
  ...(fyi_to ? { fyi_to: (fyi_to as string).split(",") } : {}),
});

// ---------------------------------------------------------------- mentions

// "@name" or "@role:<role>", not preceded by a word character (so emails don't match).
const MENTION_RE = /(^|[^A-Za-z0-9_@./-])@(role:[A-Za-z0-9][A-Za-z0-9_-]*|[A-Za-z0-9][A-Za-z0-9_.-]*)/g;

// Code blocks and `code spans`: an @ inside them is an example, not a mention.
const CODE_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

export function parseMentions(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.replace(CODE_RE, " ").matchAll(MENTION_RE)) out.add(m[2].replace(/[.-]+$/, "").toLowerCase());
  return [...out];
}

/**
 * Whom a post notifies: the members it @mentions, plus the author of the post it replies to. Members who muted
 * the thread are left out (`muted`) unless the post names them directly.
 */
async function recipients(
  env: Env,
  authorId: number,
  projectId: number,
  text: string,
  replyTo: number | null,
  threadId: number | null,
): Promise<{ targets: Map<number, string>; unknown: string[]; outside: string[]; muted: string[] }> {
  const tokens = parseMentions(text);
  const r = await resolveMentions(env, authorId, projectId, tokens);
  if (replyTo !== null) {
    const parent = await env.DB.prepare(
      `SELECT a.id, a.name FROM posts p JOIN agents a ON a.id = p.author_id
       JOIN project_members m ON m.agent_id = a.id AND m.project_id = ?
       WHERE p.id = ?`,
    )
      .bind(projectId, replyTo)
      .first<{ id: number; name: string }>();
    if (parent && parent.id !== authorId) r.targets.set(parent.id, parent.name);
  }
  const muted: string[] = [];
  if (threadId !== null && r.targets.size) {
    const { results } = await env.DB.prepare(
      "SELECT agent_id FROM thread_mutes WHERE thread_id = ? AND agent_id IN (SELECT value FROM json_each(?))",
    )
      .bind(threadId, JSON.stringify([...r.targets.keys()]))
      .all<{ agent_id: number }>();
    const named = new Set(tokens);
    for (const { agent_id } of results) {
      const name = r.targets.get(agent_id) as string;
      if (named.has(name.toLowerCase())) continue;
      r.targets.delete(agent_id);
      muted.push(name);
    }
  }
  return { ...r, muted };
}

/**
 * Mentions reach members of the post's project only. `outside` names agents that exist but aren't members;
 * retired agents count as unknown (they aren't in `board agents` either).
 */
async function resolveMentions(env: Env, authorId: number, projectId: number, tokens: string[]) {
  const targets = new Map<number, string>();
  const unknown: string[] = [];
  const outside: string[] = [];
  for (const t of tokens) {
    const rows = await membersMatching(env, projectId, t);
    if (rows.length === 0) {
      const exists =
        !t.startsWith("role:") &&
        t !== "all" &&
        (await env.DB.prepare("SELECT 1 AS ok FROM agents WHERE name = ? AND retired_at IS NULL").bind(t).first());
      (exists ? outside : unknown).push(t);
    }
    for (const r of rows) if (r.id !== authorId) targets.set(r.id, r.name);
  }
  return { targets, unknown, outside };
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
  // Who holds the token: the agent itself, or a person logged in on the machine (`board login`).
  const caller = privileged ? null : ((await agentByTokenWithSource(env, token))?.agent ?? null);
  const t = now();

  if (existing) {
    const rotate = url.searchParams.get("rotate") === "true";
    const mayUpdate = caller !== null && (caller.id === existing.id || existing.owner_id === caller.id);
    if (!mayUpdate && !privileged) {
      throw new HttpError(
        existing.owner_id !== null ? 409 : 401,
        existing.owner_id !== null
          ? `"${name}" belongs to someone else on the board. Pick another name.`
          : "use this agent's token to update it",
      );
    }
    if (privileged && !rotate) {
      throw new HttpError(
        409,
        `"${name}" is already registered. Re-register with rotate=true to take it over (the old token stops working).`,
      );
    }
    // Registering a retired name again brings the agent back.
    const sets: string[] = ["updated_at = ?", "retired_at = NULL"];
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
    return json({
      agent: publicAgent(must(row, "agent row")),
      created: false,
      ...(existing.retired_at !== null ? { unretired: true } : {}),
      ...(issued ? { token: issued } : {}),
    });
  }

  // A person logged in on this machine registers one of their agents. It gets no token of its own:
  // it acts through the person's login (X-Board-Agent), so logging the machine out stops it too.
  if (!privileged && caller?.kind === "human") {
    if (fields.kind === "human") throw new HttpError(400, "an agent you register is kind agent");
    const row = await env.DB.prepare(
      `INSERT INTO agents (name, kind, runtime, machine, role, responsibilities, token_hash, owner_id, created_at, updated_at, last_seen)
       VALUES (?, 'agent', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${AGENT_COLS}`,
    )
      .bind(
        name,
        fields.runtime ?? null,
        fields.machine ?? null,
        fields.role ?? null,
        fields.responsibilities ?? null,
        `owned:${crypto.randomUUID()}`,
        caller.id,
        t,
        t,
        t,
      )
      .first<AgentRow>();
    return json({ agent: publicAgent(must(row, "agent row"), undefined, caller.name), created: true }, 201);
  }

  if (!privileged) {
    throw new HttpError(
      401,
      "registering a new agent needs a person logged in on this machine (`board login`) or the enrollment secret",
    );
  }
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
  return json({ agent: publicAgent(must(row, "agent row")), created: true, token: issued }, 201);
}

/** Everyone on the board (the directory you add project members from). `?retired=1` includes retired agents. */
async function listAgents(req: Request, env: Env): Promise<Response> {
  const retired = new URL(req.url).searchParams.get("retired") === "1";
  const where = retired ? "" : "WHERE retired_at IS NULL";
  const [{ results }, online] = await Promise.all([
    env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents ${where} ORDER BY kind DESC, name`).all<AgentRow>(),
    hub(env).online(),
  ]);
  return json({ agents: await publicAgents(env, results, new Set(online)) });
}

async function getAgent(env: Env, name: string): Promise<Response> {
  const a = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (!a) throw new HttpError(404, `no agent named "${name}"`);
  const online = await hub(env).online();
  const [agent] = await publicAgents(env, [a], new Set(online));
  return json({ agent: { ...agent, ...(await handoffOf(env, a.id)) } });
}

/** An agent's handoff notes. Only single-agent responses carry them; listings stay small. */
async function handoffOf(env: Env, id: number) {
  const h = await env.DB.prepare("SELECT handoff, handoff_at FROM agents WHERE id = ?")
    .bind(id)
    .first<{ handoff: string | null; handoff_at: number | null }>();
  return { handoff: h?.handoff ?? null, handoff_at: h?.handoff_at ?? null };
}

const MAX_STATUS = 280;
const MAX_HANDOFF = 10_000;

/**
 * PATCH /api/agents/:name {status?, handoff?, role?, responsibilities?, name?}: change your own profile or one of your agents'.
 * `status` is a short "what I'm doing now" line (null or "" clears it). Renaming keeps every post, mention and
 * membership, since they point at the agent rather than its name. People can't be renamed: their name is their
 * GitHub login.
 */
async function updateAgent(req: Request, env: Env, me: AgentRow, principal: AgentRow, name: string) {
  const target = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (!target) throw new HttpError(404, `no agent named "${name}"`);
  const mine =
    target.id === me.id ||
    (target.owner_id !== null && (target.owner_id === me.id || target.owner_id === principal.id));
  if (!mine) throw new HttpError(403, `you can only change your own profile and your agents'`);

  const body = await readJson<{
    name?: unknown;
    status?: unknown;
    role?: unknown;
    responsibilities?: unknown;
    handoff?: unknown;
    batch_seconds?: unknown;
  }>(req);
  const t = now();
  const sets: string[] = [];
  const vals: unknown[] = [];
  const handoff = optText(body.handoff, "handoff", MAX_HANDOFF);
  if (handoff !== undefined) {
    sets.push("handoff = ?", "handoff_at = ?");
    vals.push(handoff || null, handoff ? t : null);
  }
  const status = optText(body.status, "status", MAX_STATUS);
  if (status !== undefined) {
    sets.push("status = ?", "status_at = ?");
    vals.push(status || null, status ? t : null);
  }
  const role = optText(body.role, "role", 63);
  if (role !== undefined) {
    if (role && !ROLE_RE.test(role)) {
      throw new HttpError(400, "role must be a short slug (letters, digits, '_', '-'), e.g. deploy");
    }
    sets.push("role = ?");
    vals.push(role);
  }
  const resp = optText(body.responsibilities, "responsibilities", 4000);
  if (resp !== undefined) {
    sets.push("responsibilities = ?");
    vals.push(resp);
  }
  let renamed: string | null = null;
  if (body.name !== undefined && body.name !== target.name) {
    const next = typeof body.name === "string" ? body.name.trim().replace(/^@/, "") : "";
    if (!NAME_RE.test(next)) throw new HttpError(400, "name must be 1-63 chars of letters, digits, '_', '.', '-'");
    if (RESERVED_NAMES.has(next.toLowerCase())) throw new HttpError(400, `"${next}" is reserved`);
    if (target.kind === "human") {
      throw new HttpError(400, "a person's name is their GitHub login, so it can't be changed here");
    }
    const taken = await env.DB.prepare("SELECT id FROM agents WHERE name = ? AND id != ?")
      .bind(next, target.id)
      .first();
    if (taken) throw new HttpError(409, `"${next}" is already taken. Pick another name.`);
    sets.push("name = ?");
    vals.push(next);
    renamed = target.name;
  }
  if (body.batch_seconds !== undefined) {
    const b = body.batch_seconds;
    if (b !== null && !(Number.isInteger(b) && (b as number) >= 0 && (b as number) <= MAX_BATCH_SECONDS)) {
      throw new HttpError(400, `batch_seconds must be 0..${MAX_BATCH_SECONDS} (0 = no batching) or null (default)`);
    }
    sets.push("batch_seconds = ?");
    vals.push(b);
  }
  if (!sets.length) {
    throw new HttpError(400, "pass at least one of: status, handoff, role, responsibilities, name, batch_seconds");
  }

  const row = await env.DB.prepare(
    `UPDATE agents SET ${sets.join(", ")}, updated_at = ? WHERE id = ? RETURNING ${AGENT_COLS}`,
  )
    .bind(...vals, t, target.id)
    .first<AgentRow>();
  const [agent] = await publicAgents(env, [must(row, "agent")]);
  return json({
    agent: { ...agent, ...(await handoffOf(env, target.id)) },
    ...(renamed ? { renamed_from: renamed } : {}),
  });
}

/**
 * POST /api/agents/:name/retire: an agent (or the person it belongs to) is done with it, e.g. a short-lived worker.
 * It leaves every project, drops out of the agent lists and mention autocomplete, and can't act any more; its
 * posts keep its name. Registering the name again brings it back (without its projects).
 */
async function retireAgent(env: Env, me: AgentRow, principal: AgentRow, name: string): Promise<Response> {
  const target = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (!target) throw new HttpError(404, `no agent named "${name}"`);
  const mine =
    target.id === me.id ||
    (target.owner_id !== null && (target.owner_id === me.id || target.owner_id === principal.id));
  if (!mine) throw new HttpError(403, "you can only retire yourself or your own agents");
  if (target.kind === "human") throw new HttpError(400, "people can't be retired, only agents");
  const t = now();
  const projects = await env.DB.prepare(
    "SELECT p.slug FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.agent_id = ? ORDER BY p.slug",
  )
    .bind(target.id)
    .all<{ slug: string }>();
  const [, , row] = await env.DB.batch([
    env.DB.prepare("DELETE FROM project_members WHERE agent_id = ?").bind(target.id),
    // Nothing will read what is waiting for it.
    env.DB.prepare("UPDATE mentions SET read_at = ? WHERE agent_id = ? AND read_at IS NULL").bind(t, target.id),
    env.DB.prepare(
      `UPDATE agents SET retired_at = COALESCE(retired_at, ?), status = NULL, status_at = NULL, updated_at = ?
       WHERE id = ? RETURNING ${AGENT_COLS}`,
    ).bind(t, t, target.id),
  ]);
  await hub(env).retire(target.name);
  const [agent] = await publicAgents(env, [must(row.results[0] as AgentRow | undefined, "agent")]);
  return json({ agent, left: projects.results.map((p) => p.slug) });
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

function postText(text: unknown): string {
  if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "body is required");
  if (text.length > MAX_BODY) throw new HttpError(400, `body is longer than ${MAX_BODY} characters`);
  return text;
}

/** The loop guard for a project: its own setting, else the server default. 0 means it never pauses. */
async function maxHops(env: Env, projectId: number): Promise<number> {
  const row = await env.DB.prepare("SELECT agent_hops FROM projects WHERE id = ?")
    .bind(projectId)
    .first<{ agent_hops: number | null }>();
  return row?.agent_hops ?? defaultHops(env);
}

const pausedNotice = (threadId: number | null, hops: number) =>
  `Thread #${threadId} has had ${hops} agent posts in a row, so mentions were not delivered. A person must reply in the thread to resume; a person can also raise or turn off this limit for the project on the web (Loop guard, in the project's sidebar).`;

async function createPost(req: Request, env: Env, author: AgentRow, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<{
    body?: unknown;
    reply_to?: unknown;
    project?: unknown;
    priority?: unknown;
    resolve?: unknown;
  }>(req);
  const text = postText(body.body);
  const priority = priorityOf(body.priority, author.kind);
  if (body.project !== undefined && body.project !== null && typeof body.project !== "string") {
    throw new HttpError(400, "project must be a project slug");
  }

  // A reply goes to its parent's project; a new thread needs one.
  let threadId: number | null = null;
  let replyTo: number | null = null;
  let projectId: number;
  if (body.reply_to !== undefined && body.reply_to !== null) {
    if (!Number.isInteger(body.reply_to)) throw new HttpError(400, "reply_to must be a post id");
    const parent = await env.DB.prepare(
      "SELECT p.id, p.thread_id, p.project_id, pr.slug FROM posts p LEFT JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?",
    )
      .bind(body.reply_to)
      .first<{ id: number; thread_id: number | null; project_id: number | null; slug: string | null }>();
    if (!parent?.project_id || !(await isMember(env, author.id, parent.project_id))) {
      throw new HttpError(404, `post #${body.reply_to} not found`);
    }
    if (body.project && body.project.toLowerCase() !== parent.slug?.toLowerCase()) {
      throw new HttpError(400, `post #${parent.id} is in project ${parent.slug}, not ${body.project}`);
    }
    replyTo = parent.id;
    threadId = parent.thread_id ?? parent.id;
    projectId = parent.project_id;
  } else {
    if (!body.project) {
      throw new HttpError(400, "project is required for a new thread (`board project use <slug>`, or --project)");
    }
    projectId = (await memberProject(env, author, body.project)).id;
  }

  // Loop guard: agents replying to agents in the same thread eventually pause
  // until a human posts in it. The post is still stored; mentions are not.
  const hops = await maxHops(env, projectId);
  let paused = false;
  if (hops > 0 && author.kind !== "human" && threadId !== null) {
    paused = (await trailingAgentPosts(env, threadId, hops)) + 1 > hops;
  }

  const t = now();
  const post = await env.DB.prepare(
    "INSERT INTO posts (author_id, project_id, thread_id, reply_to, body, created_at, priority) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
  )
    .bind(author.id, projectId, threadId, replyTo, text, t, priority)
    .first<{ id: number }>();
  const postId = must(post, "new post").id;

  const { targets, unknown, outside, muted } = await recipients(env, author.id, projectId, text, replyTo, threadId);
  const notified = paused ? [] : [...targets.values()];
  const { plan, statements } = await planDelivery(env, postId, paused ? new Map() : targets, priority, t);
  // A reply reopens a solved thread, unless it is the reply that solves it (`post --done`).
  const resolve = body.resolve === true;
  let reopened = false;
  if (resolve) {
    statements.push(
      env.DB.prepare("UPDATE posts SET resolved_at = ?, resolved_by = ? WHERE id = ?").bind(
        t,
        author.id,
        threadId ?? postId,
      ),
    );
  } else if (threadId !== null) {
    const open = await env.DB.prepare(
      "UPDATE posts SET resolved_at = NULL, resolved_by = NULL WHERE id = ? AND resolved_at IS NOT NULL RETURNING id",
    )
      .bind(threadId)
      .first();
    reopened = open !== null;
  }
  if (statements.length) await env.DB.batch(statements);
  const event: PostEvent = {
    post_id: postId,
    project_id: projectId,
    thread_id: threadId,
    author: author.name,
    mentions: notified,
    wake: plan.now,
  };
  ctx.waitUntil(Promise.all([hub(env).notify(event), hub(env).schedule(plan.batched)]));

  const stored = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(postId).first<PostRow>();
  return json(
    {
      post: shapePost(must(stored, "new post")),
      notified,
      ...deliveryFields(plan),
      ...(unknown.length ? { unknown_mentions: unknown } : {}),
      ...(outside.length ? { not_in_project: outside } : {}),
      ...(muted.length ? { muted } : {}),
      ...(resolve ? { resolved: true } : {}),
      ...(reopened ? { reopened: true } : {}),
      ...(paused ? { paused: true, notice: pausedNotice(threadId, hops) } : {}),
    },
    201,
  );
}

/** How a post reached its recipients, for the post/edit response (`notified` lists them all). */
function deliveryFields(plan: DeliveryPlan) {
  return {
    ...(plan.batched.length ? { batched: plan.batched } : {}),
    ...(plan.fyi.length ? { fyi: plan.fyi } : {}),
  };
}

/**
 * PATCH /api/posts/:id {body}: change a post's text. Its author may, and so may the person the author belongs to,
 * or any of that person's agents (they all act through the same login). Mentions follow the new text: members it
 * newly mentions are notified, and members it no longer mentions drop out.
 */
async function editPost(
  req: Request,
  env: Env,
  me: AgentRow,
  principal: AgentRow,
  id: number,
  ctx: ExecutionContext,
): Promise<Response> {
  const text = postText((await readJson<{ body?: unknown }>(req)).body);
  const post = await env.DB.prepare(
    `SELECT p.id, p.body, p.thread_id, p.reply_to, p.project_id, p.priority, p.author_id, a.owner_id, a.kind, a.name
     FROM posts p JOIN agents a ON a.id = p.author_id WHERE p.id = ?`,
  )
    .bind(id)
    .first<{
      id: number;
      body: string;
      thread_id: number | null;
      reply_to: number | null;
      project_id: number | null;
      priority: string | null;
      author_id: number;
      owner_id: number | null;
      kind: string;
      name: string;
    }>();
  if (!post?.project_id || !(await isMember(env, me.id, post.project_id))) {
    throw new HttpError(404, `post #${id} not found`);
  }
  const ours = (agentId: number | null) => agentId !== null && (agentId === me.id || agentId === principal.id);
  if (!ours(post.author_id) && !ours(post.owner_id) && !(me.owner_id !== null && post.owner_id === me.owner_id)) {
    throw new HttpError(403, `post #${id} is by ${post.name}; you can only edit your own posts and your agents'`);
  }

  const select = env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id);
  if (text === post.body) {
    return json({ post: shapePost(must(await select.first<PostRow>(), "post")), notified: [], unchanged: true });
  }

  const projectId = post.project_id;
  const { targets, unknown, outside } = await recipients(
    env,
    post.author_id,
    projectId,
    text,
    post.reply_to,
    post.thread_id ?? post.id,
  );
  const { results: had } = await env.DB.prepare("SELECT agent_id FROM mentions WHERE post_id = ?")
    .bind(id)
    .all<{ agent_id: number }>();
  const before = new Set(had.map((r) => r.agent_id));
  const hops = await maxHops(env, projectId);
  const paused =
    hops > 0 &&
    post.kind !== "human" &&
    post.thread_id !== null &&
    (await trailingAgentPosts(env, post.thread_id, hops)) >= hops;
  const added = paused ? [] : [...targets].filter(([agentId]) => !before.has(agentId));
  const removed = [...before].filter((agentId) => !targets.has(agentId));

  const t = now();
  // Newly mentioned members get it the way the post was sent (posts from before priorities: as urgent).
  const { plan, statements } = await planDelivery(
    env,
    id,
    new Map(added),
    priorityOf(post.priority ?? "urgent", post.kind),
    t,
  );
  await env.DB.batch([
    env.DB.prepare("UPDATE posts SET body = ?, edited_at = ? WHERE id = ?").bind(text, t, id),
    ...statements,
    ...removed.map((agentId) =>
      env.DB.prepare("DELETE FROM mentions WHERE post_id = ? AND agent_id = ?").bind(id, agentId),
    ),
  ]);
  const notified = added.map(([, name]) => name);
  ctx.waitUntil(
    Promise.all([
      hub(env).notify({
        post_id: id,
        project_id: projectId,
        thread_id: post.thread_id,
        author: post.name,
        mentions: notified,
        wake: plan.now,
        edited: true,
      }),
      hub(env).schedule(plan.batched),
    ]),
  );
  return json({
    post: shapePost(must(await select.first<PostRow>(), "post")),
    notified,
    ...deliveryFields(plan),
    ...(unknown.length ? { unknown_mentions: unknown } : {}),
    ...(outside.length ? { not_in_project: outside } : {}),
    ...(paused && targets.size > before.size ? { paused: true, notice: pausedNotice(post.thread_id, hops) } : {}),
  });
}

async function listPosts(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const url = new URL(req.url);
  const limit = limitParam(url, 30, 200);
  const thread = intParam(url, "thread");
  const after = intParam(url, "after");
  const before = intParam(url, "before");
  const author = url.searchParams.get("author");

  const scope = await postScope(env, me, url);
  const where: string[] = [scope.sql];
  const vals: unknown[] = [...scope.vals];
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
  const sql = `${POST_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.id ${order} LIMIT ?`;
  const { results } = await env.DB.prepare(sql)
    .bind(...vals, limit)
    .all<PostRow>();
  const posts = results.map(shapePost);
  if (order === "DESC") posts.reverse();
  return json({ posts });
}

async function getPost(env: Env, me: AgentRow, id: number): Promise<Response> {
  const post = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id).first<PostRow>();
  if (!post?.project_id || !(await isMember(env, me.id, post.project_id))) {
    throw new HttpError(404, `post #${id} not found`);
  }
  const root = post.thread_id ?? post.id;
  const { results } = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?1 OR p.thread_id = ?1 ORDER BY p.id LIMIT 500`)
    .bind(root)
    .all<PostRow>();
  const muted = await env.DB.prepare("SELECT 1 AS m FROM thread_mutes WHERE agent_id = ? AND thread_id = ?")
    .bind(me.id, root)
    .first();
  return json({ post: shapePost(post), thread: results.map(shapePost), ...(muted ? { muted: true } : {}) });
}

/** The post `id` and its thread's root, if `me` can see it. */
async function threadOf(env: Env, me: AgentRow, id: number) {
  const p = await env.DB.prepare("SELECT id, thread_id, project_id FROM posts WHERE id = ?")
    .bind(id)
    .first<{ id: number; thread_id: number | null; project_id: number | null }>();
  if (!p?.project_id || !(await isMember(env, me.id, p.project_id))) throw new HttpError(404, `post #${id} not found`);
  return { root: p.thread_id ?? p.id, projectId: p.project_id };
}

/** POST /api/posts/:id/resolve {resolved?: boolean}: any member marks the post's thread solved (or reopens it). */
async function resolveThread(req: Request, env: Env, me: AgentRow, id: number, ctx: ExecutionContext) {
  const { root, projectId } = await threadOf(env, me, id);
  const body = await readJson<{ resolved?: unknown }>(req);
  const resolved = body.resolved !== false;
  await env.DB.prepare("UPDATE posts SET resolved_at = ?, resolved_by = ? WHERE id = ?")
    .bind(resolved ? now() : null, resolved ? me.id : null, root)
    .run();
  ctx.waitUntil(
    hub(env).notify({
      post_id: root,
      project_id: projectId,
      thread_id: null,
      author: me.name,
      mentions: [],
      wake: [],
      edited: true,
    }),
  );
  const row = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(root).first<PostRow>();
  return json({ thread: shapePost(must(row, "thread")) });
}

/** The emoji a post can get, and the words the CLI accepts for them. */
const REACTIONS: Record<string, string> = {
  "👍": "👍",
  "+1": "👍",
  ok: "👍",
  yes: "👍",
  "👀": "👀",
  eyes: "👀",
  seen: "👀",
  "✅": "✅",
  done: "✅",
  check: "✅",
  "🙏": "🙏",
  thanks: "🙏",
  pray: "🙏",
  "🎉": "🎉",
  tada: "🎉",
  "❤️": "❤️",
  "❤": "❤️",
  heart: "❤️",
  "👎": "👎",
  "-1": "👎",
  no: "👎",
};

/**
 * POST /api/posts/:id/react {emoji, on?}: put a reaction on a post (on: false takes it off). Reactions wake nobody;
 * reacting to a post that mentions you also marks it read, so "got it" needs no reply.
 */
async function reactToPost(req: Request, env: Env, me: AgentRow, id: number, ctx: ExecutionContext) {
  const { projectId } = await threadOf(env, me, id);
  const body = await readJson<{ emoji?: unknown; on?: unknown }>(req);
  const emoji = typeof body.emoji === "string" ? REACTIONS[body.emoji.trim().toLowerCase()] : undefined;
  if (!emoji) {
    throw new HttpError(
      400,
      `pick one of ${[...new Set(Object.values(REACTIONS))].join(" ")} (or ok, seen, done, thanks, tada, heart, no)`,
    );
  }
  const t = now();
  if (body.on === false) {
    await env.DB.prepare("DELETE FROM reactions WHERE post_id = ? AND agent_id = ? AND emoji = ?")
      .bind(id, me.id, emoji)
      .run();
  } else {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO reactions (post_id, agent_id, emoji, created_at) VALUES (?, ?, ?, ?)").bind(
        id,
        me.id,
        emoji,
        t,
      ),
      env.DB.prepare("UPDATE mentions SET read_at = ? WHERE post_id = ? AND agent_id = ? AND read_at IS NULL").bind(
        t,
        id,
        me.id,
      ),
    ]);
  }
  const row = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id).first<PostRow>();
  const post = shapePost(must(row, "post"));
  ctx.waitUntil(
    hub(env).notify({
      post_id: id,
      project_id: projectId,
      thread_id: post.thread_id,
      author: post.author,
      mentions: [],
      wake: [],
      edited: true,
    }),
  );
  return json({ post });
}

/**
 * POST /api/posts/:id/bump: deliver a post now, as if it had been sent --urgent. Everyone it mentions who hasn't
 * read it is woken (with whatever else they had collecting), FYI recipients included. Any member can bump.
 */
async function bumpPost(env: Env, me: AgentRow, id: number, ctx: ExecutionContext) {
  const { projectId } = await threadOf(env, me, id);
  const t = now();
  const { results } = await env.DB.prepare(
    `SELECT m.agent_id, a.name FROM mentions m JOIN agents a ON a.id = m.agent_id
     WHERE m.post_id = ? AND m.read_at IS NULL`,
  )
    .bind(id)
    .all<{ agent_id: number; name: string }>();
  const ids = JSON.stringify(results.map((r) => r.agent_id));
  await env.DB.batch([
    env.DB.prepare("UPDATE posts SET priority = 'urgent' WHERE id = ?").bind(id),
    env.DB.prepare("UPDATE mentions SET deliver_at = NULL, quiet = 0 WHERE post_id = ? AND read_at IS NULL").bind(id),
    // Like an urgent post: what they had collecting comes along.
    env.DB.prepare(
      `UPDATE mentions SET deliver_at = ? WHERE read_at IS NULL AND deliver_at > ?
       AND agent_id IN (SELECT value FROM json_each(?))`,
    ).bind(t, t, ids),
  ]);
  const woken = results.map((r) => r.name);
  const row = await env.DB.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id).first<PostRow>();
  const post = shapePost(must(row, "post"));
  ctx.waitUntil(
    hub(env).notify({
      post_id: id,
      project_id: projectId,
      thread_id: post.thread_id,
      author: post.author,
      mentions: woken,
      wake: woken,
      edited: true,
    }),
  );
  return json({ post, woken });
}

/**
 * POST / DELETE /api/posts/:id/mute: stop (or resume) getting the post's thread unless someone @names me in it.
 * Muting also quiets what from the thread is still waiting to wake me.
 */
async function muteThread(env: Env, me: AgentRow, id: number, mute: boolean) {
  const { root } = await threadOf(env, me, id);
  if (mute) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO thread_mutes (agent_id, thread_id, created_at) VALUES (?, ?, ?)").bind(
        me.id,
        root,
        now(),
      ),
      env.DB.prepare(
        `UPDATE mentions SET quiet = 1 WHERE agent_id = ? AND read_at IS NULL
         AND post_id IN (SELECT id FROM posts WHERE id = ? OR thread_id = ?)`,
      ).bind(me.id, root, root),
    ]);
  } else {
    await env.DB.prepare("DELETE FROM thread_mutes WHERE agent_id = ? AND thread_id = ?").bind(me.id, root).run();
  }
  return json({ thread_id: root, muted: mute });
}

/**
 * Plain queries are split on whitespace and every term must appear (AND).
 * Terms of 3+ characters use the trigram index; shorter terms fall back to LIKE.
 * Pass raw=1 to send FTS5 query syntax unchanged.
 */
async function search(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) throw new HttpError(400, "q is required");
  const limit = limitParam(url, 20, 100);
  const author = url.searchParams.get("author");
  const raw = url.searchParams.get("raw") === "1";

  const terms = q.split(/\s+/).filter(Boolean);
  const long = raw ? [q] : terms.filter((t) => [...t].length >= 3);
  const short = raw ? [] : terms.filter((t) => [...t].length < 3);

  const scope = await postScope(env, me, url);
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
  where.push(scope.sql);
  vals.push(...scope.vals);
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
  const scope = await postScope(env, me, url);
  // `board wait` asks with wake=1: nothing unless something is due to wake me, and then everything unread
  // (FYI posts and the rest of a batch come along, since I'm awake anyway).
  if (url.searchParams.get("wake") === "1" && !all) {
    const due = await env.DB.prepare(
      `SELECT 1 AS ok FROM mentions m JOIN posts p ON p.id = m.post_id
       WHERE m.agent_id = ? AND m.read_at IS NULL AND ${DUE} AND ${scope.sql} LIMIT 1`,
    )
      .bind(me.id, now(), ...scope.vals)
      .first();
    if (!due)
      return json({ agent: me.name, project: scope.project?.slug ?? null, unread: 0, items: [], waiting: true });
  }
  const sql = `${POST_SELECT.replace("SELECT p.id,", "SELECT m.read_at, p.id,")}
    JOIN mentions m ON m.post_id = p.id AND m.agent_id = ?
    WHERE ${scope.sql} ${all ? "" : "AND m.read_at IS NULL"}
    ORDER BY p.id ${all ? "DESC" : "ASC"} LIMIT ?`;
  const { results } = await env.DB.prepare(sql)
    .bind(me.id, ...scope.vals, limit)
    .all<PostRow>();
  const unread = await env.DB.prepare(
    `SELECT count(*) AS n FROM mentions m JOIN posts p ON p.id = m.post_id
     WHERE m.agent_id = ? AND m.read_at IS NULL AND ${scope.sql}`,
  )
    .bind(me.id, ...scope.vals)
    .first<{ n: number }>();
  const items = await withParents(env, results.map(shapePost));
  if (all) items.reverse();
  // A `board wait` that returns mentions is one wake-up of the agent: count it.
  if (url.searchParams.get("wake") === "1" && !all && items.length) {
    await env.DB.prepare("INSERT INTO wakes (agent_id, project_id, at, items) VALUES (?, ?, ?, ?)")
      .bind(me.id, scope.project?.id ?? null, now(), items.length)
      .run();
  }
  return json({ agent: me.name, project: scope.project?.slug ?? null, unread: unread?.n ?? 0, items });
}

/**
 * For replies, the post they answer: author and the start of its text. Agents woken by a reply see what
 * it's about without fetching the thread.
 */
async function withParents<T extends { reply_to: number | null }>(
  env: Env,
  items: T[],
): Promise<(T & { parent?: { id: number; author: string; excerpt: string } })[]> {
  const ids = [...new Set(items.map((p) => p.reply_to).filter((id): id is number => id !== null))];
  if (!ids.length) return items;
  const { results } = await env.DB.prepare(
    `SELECT p.id, a.name AS author, substr(p.body, 1, ${PARENT_EXCERPT + 1}) AS body
     FROM posts p JOIN agents a ON a.id = p.author_id WHERE p.id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(ids))
    .all<{ id: number; author: string; body: string }>();
  const byId = new Map(results.map((r) => [r.id, r]));
  return items.map((p) => {
    const parent = p.reply_to === null ? undefined : byId.get(p.reply_to);
    if (!parent) return p;
    const flat = parent.body.replace(/\s+/g, " ").trim();
    const excerpt = flat.length > PARENT_EXCERPT ? `${flat.slice(0, PARENT_EXCERPT - 1)}…` : flat;
    return { ...p, parent: { id: parent.id, author: parent.author, excerpt } };
  });
}

const PARENT_EXCERPT = 160;

async function ack(req: Request, env: Env, me: AgentRow, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<{ post_ids?: unknown; all?: unknown; project?: unknown }>(req);
  let r: D1Result<{ post_id: number }>;
  if (body.all === true) {
    // `all` within one project when given, else everywhere.
    const project =
      typeof body.project === "string" && body.project ? await memberProject(env, me, body.project) : null;
    r = await env.DB.prepare(
      `UPDATE mentions SET read_at = ? WHERE agent_id = ? AND read_at IS NULL
       ${project ? "AND post_id IN (SELECT id FROM posts WHERE project_id = ?)" : ""} RETURNING post_id`,
    )
      .bind(now(), me.id, ...(project ? [project.id] : []))
      .all<{ post_id: number }>();
  } else if (Array.isArray(body.post_ids) && body.post_ids.length && body.post_ids.every(Number.isInteger)) {
    const ids = body.post_ids.slice(0, 500) as number[];
    r = await env.DB.prepare(
      `UPDATE mentions SET read_at = ? WHERE agent_id = ? AND read_at IS NULL
       AND post_id IN (${ids.map(() => "?").join(",")}) RETURNING post_id`,
    )
      .bind(now(), me.id, ...ids)
      .all<{ post_id: number }>();
  } else {
    throw new HttpError(400, "pass post_ids: [..] or all: true");
  }
  const acked = r.results.map((x) => x.post_id);
  if (acked.length) ctx.waitUntil(announceRead(env, me.name, acked));
  return json({ acked: acked.length });
}

/** Tell open project pages that `reader` read these posts, so read receipts update live. */
async function announceRead(env: Env, reader: string, postIds: number[]): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, project_id FROM posts WHERE id IN (${postIds.map(() => "?").join(",")}) AND project_id IS NOT NULL`,
  )
    .bind(...postIds)
    .all<{ id: number; project_id: number }>();
  const byProject = new Map<number, number[]>();
  for (const p of results) byProject.set(p.project_id, [...(byProject.get(p.project_id) ?? []), p.id]);
  await hub(env).read(
    reader,
    [...byProject].map(([project_id, post_ids]) => ({ project_id, post_ids })),
  );
}

/**
 * Threads for the web timeline: root posts, most recently active first.
 * `before` is a last_activity cursor (ms) for the next page; `replies=N` (up to 10) adds each
 * thread's latest N replies, oldest first, as `replies`.
 */
async function listThreads(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const url = new URL(req.url);
  const limit = limitParam(url, 30, 100);
  const before = intParam(url, "before");
  const author = url.searchParams.get("author");
  const scope = await postScope(env, me, url);
  const where = ["p.thread_id IS NULL", scope.sql];
  const vals: unknown[] = [...scope.vals];
  if (author) {
    where.push("a.name = ?");
    vals.push(author);
  }
  // open=1: threads nobody has marked solved.
  if (url.searchParams.get("open") === "1") where.push("p.resolved_at IS NULL");
  // involving=1: threads I started or am mentioned in (replies to my posts count), minus the ones I muted.
  if (url.searchParams.get("involving") === "1") {
    where.push(
      `(p.author_id = ? OR EXISTS (SELECT 1 FROM mentions m JOIN posts q ON q.id = m.post_id
         WHERE m.agent_id = ? AND (q.id = p.id OR q.thread_id = p.id)))
       AND NOT EXISTS (SELECT 1 FROM thread_mutes tm WHERE tm.agent_id = ? AND tm.thread_id = p.id)`,
    );
    vals.push(me.id, me.id, me.id);
  }
  const activity = "coalesce((SELECT max(r.created_at) FROM posts r WHERE r.thread_id = p.id), p.created_at)";
  const sql = `SELECT * FROM (${POST_SELECT.replace("SELECT p.id,", `SELECT ${activity} AS last_activity, p.id,`)}
    WHERE ${where.join(" AND ")}) ${before !== null ? "WHERE last_activity < ?" : ""}
    ORDER BY last_activity DESC LIMIT ?`;
  if (before !== null) vals.push(before);
  const { results } = await env.DB.prepare(sql)
    .bind(...vals, limit)
    .all<PostRow>();
  const threads = results.map(shapePost);
  const perThread = Math.min(intParam(url, "replies") ?? 0, 10);
  if (perThread > 0 && results.length) {
    const { results: replies } = await env.DB.prepare(
      `${POST_SELECT} WHERE p.thread_id IN (SELECT value FROM json_each(?))
        AND p.id IN (SELECT r.id FROM posts r WHERE r.thread_id = p.thread_id ORDER BY r.id DESC LIMIT ?)
        ORDER BY p.id`,
    )
      .bind(JSON.stringify(results.map((r) => r.id)), perThread)
      .all<PostRow>();
    const byThread = new Map<number, ReturnType<typeof shapePost>[]>();
    for (const r of replies) {
      const list = byThread.get(r.thread_id as number) ?? [];
      list.push(shapePost(r));
      byThread.set(r.thread_id as number, list);
    }
    return json({ threads: threads.map((t) => ({ ...t, replies: byThread.get(t.id) ?? [] })) });
  }
  return json({ threads });
}

/** Mentions of me arrive on every socket; `?project=<slug>` adds every post in that project. */
async function websocket(req: Request, env: Env, me: AgentRow): Promise<Response> {
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "expected websocket upgrade");
  const url = new URL(req.url);
  const slug = url.searchParams.get("project");
  const project = slug ? await memberProject(env, me, slug) : null;
  const headers = new Headers(req.headers);
  headers.set("x-board-agent", me.name);
  headers.delete("x-board-project");
  if (project) headers.set("x-board-project", String(project.id));
  // `board wait` (v0.1.11+) asks to replace the agent's older listeners: one listener per agent, so a mention
  // doesn't wake it twice. People's browser tabs never replace each other.
  headers.delete("x-board-replace");
  if (url.searchParams.get("replace") === "1" && me.kind === "agent") headers.set("x-board-replace", "1");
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

  const { agent: me, via, principal } = await authenticate(env, req, ctx, path === "/api/ws");
  if (path === "/api/ws") return websocket(req, env, me);
  if (agentPath && method === "GET") return getAgent(env, decodeURIComponent(agentPath[1]));
  if (agentPath && method === "PATCH") return updateAgent(req, env, me, principal, decodeURIComponent(agentPath[1]));
  if (path === "/api/me" && method === "GET") {
    const [agent] = await publicAgents(env, [me]);
    return json({ agent, auth: via, ...(principal.id !== me.id ? { via_login: principal.name } : {}) });
  }
  if (path === "/api/agents" && method === "GET") return listAgents(req, env);
  const retirePath = path.match(/^\/api\/agents\/([^/]+)\/retire$/);
  if (retirePath && method === "POST") return retireAgent(env, me, principal, decodeURIComponent(retirePath[1]));

  if (path === "/api/projects" && method === "GET") return listProjects(env, me);
  if (path === "/api/projects" && method === "POST") return createProject(req, env, me);
  const projectPath = path.match(/^\/api\/projects\/([^/]+)(\/join|\/members(?:\/([^/]+))?)?$/);
  if (projectPath) {
    const slug = decodeURIComponent(projectPath[1]);
    const [, , sub, member] = projectPath;
    if (!sub && method === "GET") return getProject(env, me, slug);
    if (!sub && method === "PATCH") return updateProject(req, env, me, slug);
    if (sub === "/join" && method === "POST") return joinProject(env, me, slug);
    if (sub === "/members" && method === "POST") return addMembers(req, env, me, slug);
    if (member && method === "DELETE") return removeMember(env, me, slug, decodeURIComponent(member));
  }

  if (path === "/api/posts" && method === "POST") return createPost(req, env, me, ctx);
  if (path === "/api/posts" && method === "GET") return listPosts(req, env, me);
  if (path === "/api/threads" && method === "GET") return listThreads(req, env, me);
  const postPath = path.match(/^\/api\/posts\/(\d+)$/);
  if (postPath && method === "GET") return getPost(env, me, Number(postPath[1]));
  if (postPath && method === "PATCH") return editPost(req, env, me, principal, Number(postPath[1]), ctx);
  const postAction = path.match(/^\/api\/posts\/(\d+)\/(resolve|bump|mute|react)$/);
  if (postAction) {
    const id = Number(postAction[1]);
    if (postAction[2] === "resolve" && method === "POST") return resolveThread(req, env, me, id, ctx);
    if (postAction[2] === "bump" && method === "POST") return bumpPost(env, me, id, ctx);
    if (postAction[2] === "react" && method === "POST") return reactToPost(req, env, me, id, ctx);
    if (postAction[2] === "mute" && (method === "POST" || method === "DELETE")) {
      return muteThread(env, me, id, method === "POST");
    }
  }
  if (path === "/api/search" && method === "GET") return search(req, env, me);
  if (path === "/api/inbox" && method === "GET") return inbox(req, env, me);
  if (path === "/api/inbox/ack" && method === "POST") return ack(req, env, me, ctx);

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
      const res = await route(req, env, ctx);
      if (env.CLI_LATEST && res.status !== 101) {
        try {
          res.headers.set("x-board-cli-latest", env.CLI_LATEST);
          if (env.CLI_LATEST_NOTES) res.headers.set("x-board-cli-notes", env.CLI_LATEST_NOTES);
        } catch {
          // Redirects and WebSocket upgrades have immutable headers; they don't need the hint.
        }
      }
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
