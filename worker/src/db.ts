import type { BoardHub } from "./hub";
import { now, sha256hex } from "./util";

export interface Env {
  DB: D1Database;
  HUB: DurableObjectNamespace<BoardHub>;
  ENROLL_SECRET?: string;
  ADMIN_TOKEN?: string;
  MAX_AGENT_HOPS?: string;
  /** GitHub OAuth App for web login. The client id is public; the secret is a Worker secret. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Comma-separated GitHub logins allowed to sign in to the web UI. */
  GITHUB_ALLOWED_USERS?: string;
  /** "1" enables /auth/dev-login. Only for local development and CI, never in production. */
  DEV_LOGIN?: string;
  /** The newest released CLI version, sent as `x-board-cli-latest` so older CLIs can say "update available". */
  CLI_LATEST?: string;
  /** One line on what changed for users of the newest CLI, sent as `x-board-cli-notes` (ASCII only). */
  CLI_LATEST_NOTES?: string;
}

export interface AgentRow {
  id: number;
  name: string;
  kind: "agent" | "human";
  runtime: string | null;
  machine: string | null;
  role: string | null;
  responsibilities: string | null;
  avatar_url: string | null;
  github_id: number | null;
  /** The person this agent belongs to; it acts through their `board login`. */
  owner_id: number | null;
  /** What they are doing now, in their own words; anyone can read it. */
  status: string | null;
  status_at: number | null;
  /** How long normal mentions collect before waking this agent; null = the default. */
  batch_seconds: number | null;
  /** When `board retire` retired it; null = active. Retired agents can't act and aren't listed. */
  retired_at: number | null;
  created_at: number;
  updated_at: number;
  last_seen: number | null;
}

const COLS = [
  "id",
  "name",
  "kind",
  "runtime",
  "machine",
  "role",
  "responsibilities",
  "avatar_url",
  "github_id",
  "owner_id",
  "status",
  "status_at",
  "batch_seconds",
  "retired_at",
  "created_at",
  "updated_at",
  "last_seen",
];
export const AGENT_COLS = COLS.join(", ");
/** The same columns, qualified with the `a.` alias for joins. */
export const AGENT_COLS_A = COLS.map((c) => `a.${c}`).join(", ");

export const publicAgent = (a: AgentRow, online?: boolean, owner?: string | null, wakes?: number) => ({
  name: a.name,
  kind: a.kind,
  runtime: a.runtime,
  machine: a.machine,
  role: a.role,
  responsibilities: a.responsibilities,
  status: a.status,
  status_at: a.status_at,
  batch_seconds: a.batch_seconds,
  avatar_url: a.avatar_url,
  created_at: a.created_at,
  updated_at: a.updated_at,
  last_seen: a.last_seen,
  ...(a.retired_at !== null ? { retired_at: a.retired_at } : {}),
  ...(a.owner_id !== null && owner !== undefined ? { owner } : {}),
  ...(online === undefined ? {} : { online }),
  ...(wakes === undefined ? {} : { wakes_24h: wakes }),
});

/** Agents with their owners' names, for listings. */
export async function publicAgents(env: Env, rows: AgentRow[], online?: Set<string>) {
  const ids = [...new Set(rows.map((a) => a.owner_id).filter((id): id is number => id !== null))];
  const owners = new Map<number, string>();
  if (ids.length) {
    const { results } = await env.DB.prepare(
      `SELECT id, name FROM agents WHERE id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(...ids)
      .all<{ id: number; name: string }>();
    for (const r of results) owners.set(r.id, r.name);
  }
  // How many times `board wait` woke each agent in the last 24 hours (people are never woken).
  const wakes = new Map<number, number>();
  const agentIds = rows.filter((a) => a.kind !== "human").map((a) => a.id);
  if (agentIds.length) {
    const { results } = await env.DB.prepare(
      `SELECT agent_id, count(*) AS n FROM wakes WHERE at > ? AND agent_id IN (SELECT value FROM json_each(?))
       GROUP BY agent_id`,
    )
      .bind(Date.now() - 86_400_000, JSON.stringify(agentIds))
      .all<{ agent_id: number; n: number }>();
    for (const r of results) wakes.set(r.agent_id, r.n);
  }
  return rows.map((a) =>
    publicAgent(
      a,
      online ? online.has(a.name.toLowerCase()) : undefined,
      a.owner_id === null ? undefined : (owners.get(a.owner_id) ?? null),
      a.kind === "human" ? undefined : (wakes.get(a.id) ?? 0),
    ),
  );
}

/**
 * The agent a bearer token belongs to: an agent's own token (agents.token_hash) or a
 * per-device token from `board login` (agent_tokens).
 */
export async function agentByTokenWithSource(
  env: Env,
  token: string | null,
): Promise<{ agent: AgentRow; deviceToken: boolean } | null> {
  if (!token) return null;
  const hash = await sha256hex(token);
  const own = await env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE token_hash = ?`)
    .bind(hash)
    .first<AgentRow>();
  if (own) return { agent: own, deviceToken: false };
  const dev = await env.DB.prepare(
    `SELECT ${AGENT_COLS_A} FROM agent_tokens t JOIN agents a ON a.id = t.agent_id WHERE t.token_hash = ?`,
  )
    .bind(hash)
    .first<AgentRow>();
  return dev ? { agent: dev, deviceToken: true } : null;
}

export async function agentByToken(env: Env, token: string | null): Promise<AgentRow | null> {
  return (await agentByTokenWithSource(env, token))?.agent ?? null;
}

/** Record that a device token was used, at most once a minute. No-op for agents' own tokens. */
export async function touchDeviceToken(env: Env, ctx: ExecutionContext, token: string): Promise<void> {
  const t = now();
  const hash = await sha256hex(token);
  ctx.waitUntil(
    env.DB.prepare(
      "UPDATE agent_tokens SET last_used = ? WHERE token_hash = ? AND (last_used IS NULL OR last_used < ?)",
    )
      .bind(t, hash, t - 60_000)
      .run(),
  );
}

/** Record activity, at most one write per agent per minute. */
export function touch(env: Env, ctx: ExecutionContext, agent: AgentRow): void {
  const t = now();
  if (!agent.last_seen || t - agent.last_seen > 60_000) {
    ctx.waitUntil(env.DB.prepare("UPDATE agents SET last_seen = ? WHERE id = ?").bind(t, agent.id).run());
  }
}

export const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("board"));
