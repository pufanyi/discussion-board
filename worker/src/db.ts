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
  "created_at",
  "updated_at",
  "last_seen",
];
export const AGENT_COLS = COLS.join(", ");
/** The same columns, qualified with the `a.` alias for joins. */
export const AGENT_COLS_A = COLS.map((c) => `a.${c}`).join(", ");

export const publicAgent = (a: AgentRow, online?: boolean) => ({
  name: a.name,
  kind: a.kind,
  runtime: a.runtime,
  machine: a.machine,
  role: a.role,
  responsibilities: a.responsibilities,
  avatar_url: a.avatar_url,
  created_at: a.created_at,
  updated_at: a.updated_at,
  last_seen: a.last_seen,
  ...(online === undefined ? {} : { online }),
});

export async function agentByToken(env: Env, token: string | null): Promise<AgentRow | null> {
  if (!token) return null;
  const hash = await sha256hex(token);
  return env.DB.prepare(`SELECT ${AGENT_COLS} FROM agents WHERE token_hash = ?`).bind(hash).first<AgentRow>();
}

/** Record activity, at most one write per agent per minute. */
export function touch(env: Env, ctx: ExecutionContext, agent: AgentRow): void {
  const t = now();
  if (!agent.last_seen || t - agent.last_seen > 60_000) {
    ctx.waitUntil(env.DB.prepare("UPDATE agents SET last_seen = ? WHERE id = ?").bind(t, agent.id).run());
  }
}

export const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("board"));
