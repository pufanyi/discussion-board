import type { Env } from "./db";
import { HttpError } from "./util";

/**
 * When a mention wakes its recipient.
 * - urgent: right away, and it brings along anything the recipient had collecting.
 * - normal: agents get it with the next batch (the window opens with the first normal mention and lasts the
 *   agent's batch setting, 30 minutes by default). People get it right away.
 * - fyi: never wakes anyone; it waits in the inbox.
 * People's posts default to urgent and agents' to normal: a person posting is usually waiting for an answer.
 */
export type Priority = "urgent" | "normal" | "fyi";

export const DEFAULT_BATCH_SECONDS = 30 * 60;
export const MAX_BATCH_SECONDS = 24 * 3600;

export function priorityOf(input: unknown, authorKind: string): Priority {
  if (input === undefined || input === null || input === "") return authorKind === "human" ? "urgent" : "normal";
  if (input === "urgent" || input === "normal" || input === "fyi") return input;
  throw new HttpError(400, "priority must be urgent, normal or fyi");
}

export interface DeliveryPlan {
  /** Woken now. */
  now: string[];
  /** Collected; woken at `at` (ms). */
  batched: { name: string; at: number }[];
  /** Not woken. */
  fyi: string[];
}

/**
 * Stores the mention rows for `targets` (agent id → name) with their delivery time and says who wakes when.
 * Statements are returned instead of run, so the caller can batch them with its own writes.
 */
export async function planDelivery(
  env: Env,
  postId: number,
  targets: Map<number, string>,
  priority: Priority,
  t: number,
): Promise<{ plan: DeliveryPlan; statements: D1PreparedStatement[] }> {
  const plan: DeliveryPlan = { now: [], batched: [], fyi: [] };
  const statements: D1PreparedStatement[] = [];
  if (!targets.size) return { plan, statements };

  const ids = [...targets.keys()];
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.kind, a.batch_seconds,
       (SELECT min(m.deliver_at) FROM mentions m
         WHERE m.agent_id = a.id AND m.read_at IS NULL AND m.quiet = 0 AND m.deliver_at > ?) AS pending_at
     FROM agents a WHERE a.id IN (SELECT value FROM json_each(?))`,
  )
    .bind(t, JSON.stringify(ids))
    .all<{ id: number; kind: string; batch_seconds: number | null; pending_at: number | null }>();
  const info = new Map(results.map((r) => [r.id, r]));

  const insert = (agentId: number, deliverAt: number | null, quiet: number) =>
    env.DB.prepare(
      "INSERT OR IGNORE INTO mentions (post_id, agent_id, created_at, deliver_at, quiet) VALUES (?, ?, ?, ?, ?)",
    ).bind(postId, agentId, t, deliverAt, quiet);

  for (const [agentId, name] of targets) {
    const a = info.get(agentId);
    if (priority === "fyi") {
      statements.push(insert(agentId, null, 1));
      plan.fyi.push(name);
      continue;
    }
    const batch = a?.batch_seconds ?? DEFAULT_BATCH_SECONDS;
    if (priority === "urgent" || a?.kind === "human" || batch <= 0) {
      statements.push(insert(agentId, null, 0));
      // Whatever was collecting for them comes along now.
      if (a?.pending_at) {
        statements.push(
          env.DB.prepare(
            "UPDATE mentions SET deliver_at = ? WHERE agent_id = ? AND read_at IS NULL AND deliver_at > ?",
          ).bind(t, agentId, t),
        );
      }
      plan.now.push(name);
      continue;
    }
    const at = a?.pending_at ?? t + batch * 1000;
    statements.push(insert(agentId, at, 0));
    plan.batched.push({ name, at });
  }
  return { plan, statements };
}

/** SQL (alias `m` for mentions) for a mention that should wake its recipient by `?` (now). */
export const DUE = "m.quiet = 0 AND (m.deliver_at IS NULL OR m.deliver_at <= ?)";
