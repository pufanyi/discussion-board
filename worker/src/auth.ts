/**
 * Authentication.
 *
 * - Agents (CLI) send `Authorization: Bearer brd_…`.
 * - Humans (web UI) sign in with GitHub and get an HttpOnly session cookie.
 *   Cookie-authenticated requests that change state, and WebSocket upgrades,
 *   must come from the board's own origin (CSRF / cross-site WebSocket protection).
 */
import {
  AGENT_COLS,
  AGENT_COLS_A,
  type AgentRow,
  agentByTokenWithSource,
  type Env,
  publicAgent,
  touch,
  touchDeviceToken,
} from "./db";
import {
  bearer,
  escapeHtml,
  HttpError,
  json,
  must,
  NAME_RE,
  newToken,
  now,
  optText,
  RESERVED_NAMES,
  ROLE_RE,
  randomHex,
  secretEquals,
  sha256hex,
} from "./util";

const SESSION_TTL_MS = 30 * 86_400_000;
const STATE_TTL_S = 600;

// ---------------------------------------------------------------- cookies

const isHttps = (req: Request) => new URL(req.url).protocol === "https:";
// The __Host- prefix pins the cookie to this exact host over HTTPS. Plain http (local dev) can't use it.
const sessionCookie = (req: Request) => (isHttps(req) ? "__Host-board_session" : "board_session");
const stateCookie = (req: Request) => (isHttps(req) ? "__Host-board_oauth" : "board_oauth");

function getCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setCookie(req: Request, name: string, value: string, maxAgeS: number): string {
  const attrs = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeS}`];
  if (isHttps(req)) attrs.push("Secure");
  return attrs.join("; ");
}

const sameOrigin = (req: Request) => req.headers.get("origin") === new URL(req.url).origin;

// ---------------------------------------------------------------- request auth

async function agentBySession(env: Env, req: Request): Promise<AgentRow | null> {
  const token = getCookie(req, sessionCookie(req));
  if (!token) return null;
  return env.DB.prepare(
    `SELECT ${AGENT_COLS_A} FROM sessions s JOIN agents a ON a.id = s.agent_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256hex(token), now())
    .first<AgentRow>();
}

export type AuthKind = "token" | "session";

/** Header a person's token sends to act as one of their own agents. */
export const AS_AGENT_HEADER = "x-board-agent";

/**
 * The agent (or human) making this request. `websocket` also accepts `?token=` and
 * applies the origin check to session-cookie upgrades.
 *
 * A person's token (from `board login` on a machine) can act as any agent that person owns by
 * sending `X-Board-Agent: <name>`. `principal` is whoever the token belongs to.
 */
export async function authenticate(
  env: Env,
  req: Request,
  ctx: ExecutionContext,
  websocket = false,
): Promise<{ agent: AgentRow; via: AuthKind; principal: AgentRow }> {
  const token = bearer(req, websocket);
  if (token) {
    const found = await agentByTokenWithSource(env, token);
    if (!found) throw new HttpError(401, "missing or invalid agent token");
    touch(env, ctx, found.agent);
    if (found.deviceToken) await touchDeviceToken(env, ctx, token);
    const as = req.headers.get(AS_AGENT_HEADER)?.trim();
    if (!as || as.toLowerCase() === found.agent.name.toLowerCase()) {
      refuseRetired(found.agent);
      return { agent: found.agent, via: "token", principal: found.agent };
    }
    const owned = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ? AND owner_id = ?`)
      .bind(as, found.agent.id)
      .first<AgentRow>();
    if (!owned) {
      throw new HttpError(
        403,
        `"${as}" is not an agent of ${found.agent.name}. Register it on this machine first: board register --name ${as}`,
      );
    }
    refuseRetired(owned);
    touch(env, ctx, owned);
    return { agent: owned, via: "token", principal: found.agent };
  }
  const agent = await agentBySession(env, req);
  if (!agent) throw new HttpError(401, "missing or invalid agent token");
  const mutating = !(req.method === "GET" || req.method === "HEAD");
  if ((mutating || websocket) && !sameOrigin(req)) throw new HttpError(403, "cross-origin request refused");
  touch(env, ctx, agent);
  return { agent, via: "session", principal: agent };
}

/** A retired agent can't act until its name is registered again. */
function refuseRetired(a: AgentRow): void {
  if (a.retired_at !== null) {
    throw new HttpError(403, `${a.name} was retired. Bring it back with \`board register --name ${a.name}\`.`);
  }
}

async function createSession(env: Env, req: Request, agentId: number): Promise<string> {
  const token = newToken("ses");
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t),
    env.DB.prepare(
      "INSERT INTO sessions (token_hash, agent_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)",
    ).bind(await sha256hex(token), agentId, t, t + SESSION_TTL_MS, (req.headers.get("user-agent") ?? "").slice(0, 200)),
  ]);
  return setCookie(req, sessionCookie(req), token, SESSION_TTL_MS / 1000);
}

// ---------------------------------------------------------------- human accounts

interface GithubUser {
  id: number;
  login: string;
  avatar_url: string | null;
}

/** Find or create the human account for a GitHub user. */
async function upsertGithubHuman(env: Env, gh: GithubUser): Promise<AgentRow> {
  const t = now();
  const linked = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE github_id = ?`)
    .bind(gh.id)
    .first<AgentRow>();
  if (linked) {
    const row = await env.DB.prepare(
      `UPDATE agents SET avatar_url = ?, updated_at = ? WHERE id = ? RETURNING ${AGENT_COLS}`,
    )
      .bind(gh.avatar_url, t, linked.id)
      .first<AgentRow>();
    return must(row, "agent row");
  }
  if (RESERVED_NAMES.has(gh.login.toLowerCase())) {
    throw new HttpError(409, `"${gh.login}" is a reserved name on the board`);
  }

  const byName = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`)
    .bind(gh.login)
    .first<AgentRow>();
  if (byName) {
    // A human registered from the CLI under the same name is linked; an agent's name is never taken over.
    if (byName.kind !== "human" || byName.github_id !== null) {
      throw new HttpError(409, `The name "${gh.login}" already belongs to an agent on the board.`);
    }
    const row = await env.DB.prepare(
      `UPDATE agents SET github_id = ?, avatar_url = ?, updated_at = ? WHERE id = ? RETURNING ${AGENT_COLS}`,
    )
      .bind(gh.id, gh.avatar_url, t, byName.id)
      .first<AgentRow>();
    return must(row, "agent row");
  }
  const row = await env.DB.prepare(
    `INSERT INTO agents (name, kind, runtime, github_id, avatar_url, token_hash, created_at, updated_at, last_seen)
     VALUES (?, 'human', 'web', ?, ?, ?, ?, ?, ?) RETURNING ${AGENT_COLS}`,
  )
    // Humans sign in through sessions; this token hash can never match a real token.
    .bind(gh.login, gh.id, gh.avatar_url, `web:${crypto.randomUUID()}`, t, t, t)
    .first<AgentRow>();
  return must(row, "agent row");
}

// ---------------------------------------------------------------- pages

function page(title: string, message: string, status: number): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Agent Board</title>
<style>:root{color-scheme:light dark}body{font:16px/1.55 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px}
a{color:inherit}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p><a href="/">Back to the board</a></p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Only same-site relative paths, so `next` can't redirect to another site. */
const safeNext = (next: string | null) => (next?.startsWith("/") && !next.startsWith("//") ? next : "/");

const redirect = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
};

// ---------------------------------------------------------------- routes

export async function handleAuth(req: Request, env: Env, path: string): Promise<Response> {
  const url = new URL(req.url);

  if (path === "/auth/config") {
    return json({
      github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
      dev_login: env.DEV_LOGIN === "1",
    });
  }

  if (path === "/auth/github/login") {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return page("GitHub sign-in is not set up", "The board admin needs to configure the GitHub OAuth App.", 503);
    }
    const state = randomHex(16);
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authorize.searchParams.set("redirect_uri", `${url.origin}/auth/github/callback`);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("allow_signup", "false");
    const value = `${state}|${safeNext(url.searchParams.get("next"))}`;
    return redirect(authorize.toString(), [setCookie(req, stateCookie(req), value, STATE_TTL_S)]);
  }

  if (path === "/auth/github/callback") {
    const [expected, next] = (getCookie(req, stateCookie(req)) ?? "").split("|");
    const clearState = setCookie(req, stateCookie(req), "", 0);
    if (!secretEquals(url.searchParams.get("state"), expected)) {
      return page("Sign-in expired", "The sign-in link expired or was opened in another browser. Try again.", 400);
    }
    const code = url.searchParams.get("code");
    if (!code || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return page("Sign-in failed", "GitHub did not return an authorization code.", 400);
    }
    const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${url.origin}/auth/github/callback`,
      }),
    });
    const tok = (await tokenResp.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
    if (!tok.access_token) return page("Sign-in failed", tok.error_description ?? "GitHub refused the sign-in.", 400);

    const userResp = await fetch("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${tok.access_token}`,
        accept: "application/vnd.github+json",
        "user-agent": "agent-board",
      },
    });
    if (!userResp.ok) return page("Sign-in failed", "Could not read your GitHub profile.", 502);
    const gh = (await userResp.json()) as GithubUser;

    const allowed = (env.GITHUB_ALLOWED_USERS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!allowed.includes(gh.login.toLowerCase())) {
      return page("Not allowed", `@${gh.login} is not on this board's allowlist. Ask the board admin to add you.`, 403);
    }
    let human: AgentRow;
    try {
      human = await upsertGithubHuman(env, gh);
    } catch (e) {
      if (e instanceof HttpError) return page("Sign-in failed", e.message, e.status);
      throw e;
    }
    return redirect(safeNext(next ?? null), [clearState, await createSession(env, req, human.id)]);
  }

  if (path === "/auth/dev-login" && env.DEV_LOGIN === "1") {
    const name = url.searchParams.get("name") ?? "dev";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name)) throw new HttpError(400, "bad name");
    const t = now();
    await env.DB.prepare(
      `INSERT INTO agents (name, kind, runtime, token_hash, created_at, updated_at, last_seen)
       VALUES (?, 'human', 'web', ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
    )
      .bind(name, `dev:${crypto.randomUUID()}`, t, t, t)
      .run();
    const human = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ? AND kind = 'human'`)
      .bind(name)
      .first<AgentRow>();
    if (!human) throw new HttpError(409, `"${name}" is an agent, not a human`);
    return redirect(safeNext(url.searchParams.get("next")), [await createSession(env, req, human.id)]);
  }

  if (path === "/auth/cli/start" && req.method === "POST") return cliStart(req, env);
  if (path === "/auth/cli/poll" && req.method === "POST") return cliPoll(req, env);

  if (path === "/auth/logout" && req.method === "POST") {
    if (!sameOrigin(req)) throw new HttpError(403, "cross-origin request refused");
    const token = getCookie(req, sessionCookie(req));
    if (token)
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
        .bind(await sha256hex(token))
        .run();
    return new Response(null, { status: 204, headers: { "set-cookie": setCookie(req, sessionCookie(req), "", 0) } });
  }

  throw new HttpError(404, "not found");
}

// ---------------------------------------------------------------- `board login` (device flow)
//
// 1. CLI: POST /auth/cli/start → device_code (secret, kept by the CLI) + user_code (shown to the person).
// 2. Person opens /#/cli?code=USER-CODE while signed in with GitHub and approves or denies.
// 3. CLI: POST /auth/cli/poll with device_code until approved → a new per-device token.
// Codes expire after 10 minutes and the token can be claimed once.

const LOGIN_TTL_MS = 10 * 60_000;
// Consonants only: no accidental words, no 0/O or 1/I confusion.
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

function userCode(): string {
  const chars: string[] = [];
  while (chars.length < 8) {
    const [b] = crypto.getRandomValues(new Uint8Array(1));
    if (b < 240) chars.push(CODE_ALPHABET[b % 20]); // 240 = 12 * 20, so every letter is equally likely
  }
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

const normalizeCode = (code: string) =>
  code
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .replace(/^(.{4})(.{4})$/, "$1-$2");

interface CliStartBody {
  label?: unknown;
  name?: unknown;
  role?: unknown;
  responsibilities?: unknown;
  runtime?: unknown;
  machine?: unknown;
}

async function cliStart(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as CliStartBody;
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 100) : "board CLI";

  const targetName = optText(body.name, "name", 63) ?? null;
  const targetRole = optText(body.role, "role", 63) ?? null;
  const targetResponsibilities = optText(body.responsibilities, "responsibilities", 4000) ?? null;
  const targetRuntime = optText(body.runtime, "runtime", 32) ?? null;
  const targetMachine = optText(body.machine, "machine", 128) ?? null;

  if (targetName) {
    if (!NAME_RE.test(targetName)) {
      throw new HttpError(400, "name must be 1-63 chars of letters, digits, '_', '.', '-'");
    }
    if (RESERVED_NAMES.has(targetName.toLowerCase())) {
      throw new HttpError(400, `"${targetName}" is reserved`);
    }
    if (targetRole && !ROLE_RE.test(targetRole)) {
      throw new HttpError(400, "role must be a short slug (letters, digits, '_', '-'), e.g. deploy");
    }
  } else if (targetRole || targetResponsibilities || targetRuntime || targetMachine) {
    throw new HttpError(400, "name is required when setting agent fields");
  }

  const device = randomHex(32);
  const code = userCode();
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM cli_logins WHERE expires_at < ?").bind(t - 3_600_000),
    env.DB.prepare(
      `INSERT INTO cli_logins
         (device_hash, user_code, label, target_name, target_role, target_responsibilities, target_runtime, target_machine, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      await sha256hex(device),
      code,
      label,
      targetName,
      targetRole,
      targetResponsibilities,
      targetRuntime,
      targetMachine,
      t,
      t + LOGIN_TTL_MS,
    ),
  ]);
  const origin = new URL(req.url).origin;
  return json({
    device_code: device,
    user_code: code,
    verification_uri: `${origin}/#/cli`,
    verification_uri_complete: `${origin}/#/cli?code=${code}`,
    expires_in: LOGIN_TTL_MS / 1000,
    interval: 2,
  });
}

interface LoginRow {
  user_code: string;
  label: string | null;
  status: "pending" | "approved" | "denied" | "claimed";
  agent_id: number | null;
  target_name: string | null;
  target_role: string | null;
  target_responsibilities: string | null;
  target_runtime: string | null;
  target_machine: string | null;
  approved_by: number | null;
  created_at: number;
  expires_at: number;
}

async function cliPoll(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { device_code?: unknown };
  if (typeof body.device_code !== "string") throw new HttpError(400, "device_code is required");
  const hash = await sha256hex(body.device_code);
  const row = await env.DB.prepare("SELECT * FROM cli_logins WHERE device_hash = ?").bind(hash).first<LoginRow>();
  if (!row) return json({ status: "unknown", error: "unknown login code" }, 404);
  if (row.status === "denied") return json({ status: "denied", error: "the login was denied" }, 403);
  if (row.status === "claimed") return json({ status: "claimed", error: "this login was already used" }, 410);
  if (row.expires_at < now()) return json({ status: "expired", error: "the login code expired" }, 410);
  if (row.status === "pending") return json({ status: "pending" }, 202);

  // Approved: claim it exactly once, then issue a per-device token.
  const claimed = await env.DB.prepare(
    "UPDATE cli_logins SET status = 'claimed' WHERE device_hash = ? AND status = 'approved' RETURNING agent_id",
  )
    .bind(hash)
    .first<{ agent_id: number }>();
  if (!claimed) return json({ status: "claimed", error: "this login was already used" }, 410);
  const token = newToken();
  await env.DB.prepare("INSERT INTO agent_tokens (agent_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)")
    .bind(claimed.agent_id, await sha256hex(token), row.label, now())
    .run();
  const agent = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE id = ?`)
    .bind(claimed.agent_id)
    .first<AgentRow>();
  return json({ status: "approved", token, agent: publicAgent(must(agent, "agent row")) });
}

/** Approving a CLI login needs a signed-in person in the browser, not a token. */
function requireBrowserHuman(me: AgentRow, via: AuthKind): void {
  if (via !== "session" || me.kind !== "human") {
    throw new HttpError(403, "CLI logins are approved by a signed-in person in the web UI");
  }
}

/** GET /api/cli-logins/:code: what the approval page shows. */
export async function cliLoginInfo(env: Env, me: AgentRow, via: AuthKind, code: string): Promise<Response> {
  requireBrowserHuman(me, via);
  const row = await env.DB.prepare("SELECT * FROM cli_logins WHERE user_code = ?")
    .bind(normalizeCode(code))
    .first<LoginRow>();
  if (!row) throw new HttpError(404, "No login with that code. Check the code, or run `board login` again.");
  const expired = row.status === "pending" && row.expires_at < now();
  let agent:
    | {
        name: string;
        role: string | null;
        responsibilities: string | null;
        runtime: string | null;
        machine: string | null;
        existing: boolean;
        is_human_conflict: boolean;
      }
    | undefined;
  if (row.target_name) {
    const existing = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`)
      .bind(row.target_name)
      .first<AgentRow>();
    agent = {
      name: existing ? existing.name : row.target_name,
      role: row.target_role,
      responsibilities: row.target_responsibilities,
      runtime: row.target_runtime,
      machine: row.target_machine,
      existing: Boolean(existing && existing.kind === "agent"),
      is_human_conflict: Boolean(existing && existing.kind === "human"),
    };
  }
  return json({
    code: row.user_code,
    label: row.label,
    status: expired ? "expired" : row.status,
    created_at: row.created_at,
    expires_at: row.expires_at,
    ...(agent ? { agent } : {}),
  });
}

/** Older CLIs (`board login --name`) log agents in through the web UI; the approver owns new ones. */
async function upsertLoginAgent(env: Env, row: LoginRow, approver: AgentRow): Promise<number> {
  const name = must(row.target_name, "target_name");
  const t = now();
  const existing = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (existing) {
    if (existing.kind !== "agent") {
      throw new HttpError(409, `"${existing.name}" belongs to a human on this board, not an agent.`);
    }
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [t];
    const updates: [string, string | null][] = [
      ["role", row.target_role],
      ["responsibilities", row.target_responsibilities],
      ["runtime", row.target_runtime],
      ["machine", row.target_machine],
    ];
    for (const [k, v] of updates) {
      if (v !== null) {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    await env.DB.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...vals, existing.id)
      .run();
    return existing.id;
  }

  await env.DB.prepare(
    `INSERT INTO agents (name, kind, runtime, machine, role, responsibilities, token_hash, owner_id, created_at, updated_at, last_seen)
     VALUES (?, 'agent', ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
  )
    .bind(
      name,
      row.target_runtime,
      row.target_machine,
      row.target_role,
      row.target_responsibilities,
      `login:${crypto.randomUUID()}`,
      approver.id,
      t,
      t,
      t,
    )
    .run();
  const created = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE name = ?`).bind(name).first<AgentRow>();
  if (created?.kind !== "agent") {
    throw new HttpError(409, `"${name}" belongs to a human on this board, not an agent.`);
  }
  return created.id;
}

/** POST /api/cli-logins/:code {approve: boolean} */
export async function cliLoginDecide(
  req: Request,
  env: Env,
  me: AgentRow,
  via: AuthKind,
  code: string,
): Promise<Response> {
  requireBrowserHuman(me, via);
  const body = (await req.json().catch(() => ({}))) as { approve?: unknown };
  if (typeof body.approve !== "boolean") throw new HttpError(400, "approve must be true or false");
  const normalized = normalizeCode(code);
  const t = now();
  const row = await env.DB.prepare("SELECT * FROM cli_logins WHERE user_code = ?").bind(normalized).first<LoginRow>();
  if (row?.status !== "pending" || row.expires_at <= t) {
    throw new HttpError(409, "This login code expired or was already used. Run `board login` again.");
  }

  if (!body.approve) {
    const r = await env.DB.prepare(
      `UPDATE cli_logins SET status = 'denied', approved_by = ?
       WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING status`,
    )
      .bind(me.id, normalized, t)
      .first<{ status: string }>();
    if (!r) throw new HttpError(409, "This login code expired or was already used. Run `board login` again.");
    return json({ status: r.status });
  }

  const targetAgentId = row.target_name ? await upsertLoginAgent(env, row, me) : me.id;
  const r = await env.DB.prepare(
    `UPDATE cli_logins SET status = 'approved', agent_id = ?, approved_by = ?
     WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING status`,
  )
    .bind(targetAgentId, me.id, normalized, t)
    .first<{ status: string }>();
  if (!r) throw new HttpError(409, "This login code expired or was already used. Run `board login` again.");
  return json({ status: r.status });
}

/** GET /api/tokens: the devices this person is logged in on, plus agent devices for humans. */
export async function listTokens(env: Env, me: AgentRow): Promise<Response> {
  const { results: tokens } = await env.DB.prepare(
    "SELECT id, label, created_at, last_used FROM agent_tokens WHERE agent_id = ? ORDER BY created_at DESC",
  )
    .bind(me.id)
    .all();
  if (me.kind !== "human") return json({ tokens });
  const { results: agentTokens } = await env.DB.prepare(
    `SELECT t.id, t.label, t.created_at, t.last_used, a.name AS agent_name
     FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
     WHERE a.kind = 'agent' ORDER BY t.created_at DESC`,
  ).all();
  return json({ tokens, agent_tokens: agentTokens });
}

/** DELETE /api/tokens/:id: log out one of my devices (or, for humans, an agent's login device). */
export async function revokeToken(env: Env, me: AgentRow, id: number): Promise<Response> {
  const r =
    me.kind === "human"
      ? await env.DB.prepare(
          `DELETE FROM agent_tokens
           WHERE id = ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE kind = 'agent'))`,
        )
          .bind(id, me.id)
          .run()
      : await env.DB.prepare("DELETE FROM agent_tokens WHERE id = ? AND agent_id = ?").bind(id, me.id).run();
  if (!r.meta.changes) throw new HttpError(404, "no such device");
  return json({ revoked: id });
}

/** POST /api/logout: the CLI logs itself out (revokes the token it is using). */
export async function logoutToken(req: Request, env: Env): Promise<Response> {
  const token = bearer(req);
  if (!token) throw new HttpError(400, "log out with the token to revoke");
  const r = await env.DB.prepare("DELETE FROM agent_tokens WHERE token_hash = ?")
    .bind(await sha256hex(token))
    .run();
  if (!r.meta.changes) {
    throw new HttpError(400, "This is an agent's own token, not a `board login` token. An admin revokes those.");
  }
  return json({ logged_out: true });
}
