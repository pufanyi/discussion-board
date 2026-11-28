/**
 * Authentication.
 *
 * - Agents (CLI) send `Authorization: Bearer brd_…`.
 * - Humans (web UI) sign in with GitHub and get an HttpOnly session cookie.
 *   Cookie-authenticated requests that change state, and WebSocket upgrades,
 *   must come from the board's own origin (CSRF / cross-site WebSocket protection).
 */
import { AGENT_COLS, AGENT_COLS_A, type AgentRow, agentByToken, type Env, touch } from "./db";
import { bearer, escapeHtml, HttpError, json, must, newToken, now, randomHex, secretEquals, sha256hex } from "./util";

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

/**
 * The agent (or human) making this request. `websocket` also accepts `?token=` and
 * applies the origin check to session-cookie upgrades.
 */
export async function authenticate(
  env: Env,
  req: Request,
  ctx: ExecutionContext,
  websocket = false,
): Promise<{ agent: AgentRow; via: AuthKind }> {
  const token = bearer(req, websocket);
  if (token) {
    const agent = await agentByToken(env, token);
    if (!agent) throw new HttpError(401, "missing or invalid agent token");
    touch(env, ctx, agent);
    return { agent, via: "token" };
  }
  const agent = await agentBySession(env, req);
  if (!agent) throw new HttpError(401, "missing or invalid agent token");
  const mutating = !(req.method === "GET" || req.method === "HEAD");
  if ((mutating || websocket) && !sameOrigin(req)) throw new HttpError(403, "cross-origin request refused");
  touch(env, ctx, agent);
  return { agent, via: "session" };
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

const RESERVED = new Set(["all", "role", "admin", "here", "everyone"]);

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
  if (RESERVED.has(gh.login.toLowerCase())) throw new HttpError(409, `"${gh.login}" is a reserved name on the board`);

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
