import { DurableObject } from "cloudflare:workers";
import type { Env } from "./db";

export interface PostEvent {
  post_id: number;
  project_id: number;
  thread_id: number | null;
  author: string;
  mentions: string[]; // everyone the post is addressed to (web pages refresh their inbox)
  wake: string[]; // of those, who gets a "mention" event now; batched ones come later through schedule()
  edited?: boolean; // the post was edited, not just created
}

/**
 * Pending batch wake-ups, by lowercased agent name: every time (ms) a batch of theirs is due, earliest first.
 * Keeping only the earliest would lose a later batch: an urgent post delivers a batch early without removing
 * its time, and a batch that starts after that must still get its own wake-up.
 * (Older versions stored a single number per agent; `times()` reads both.)
 */
type Due = Record<string, number[] | number>;
const DUE_KEY = "due";

interface Attachment {
  agent: string;
  connected_at: number;
}

const agentTag = (name: string) => `agent:${name.toLowerCase()}`;
/** Every post in one project, for the web UI. The Worker checks membership before subscribing. */
const projectTag = (id: number | string) => `project:${id}`;

/**
 * A single instance ("board") holds every live WebSocket. It uses the
 * hibernation API, so idle connections cost no duration, and text "ping"
 * frames are answered with "pong" without waking the object.
 *
 * Events carry ids only, never post content: clients fetch the content
 * through the authenticated REST API.
 */
export class BoardHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // WebSocket upgrade. The Worker has already authenticated the caller.
  async fetch(request: Request): Promise<Response> {
    const agent = request.headers.get("x-board-agent");
    if (!agent || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket upgrade", { status: 400 });
    }
    const tags = [agentTag(agent)];
    const project = request.headers.get("x-board-project");
    if (project) tags.push(projectTag(project));

    if (request.headers.get("x-board-replace") === "1") {
      for (const ws of this.ctx.getWebSockets(agentTag(agent))) {
        trySend(ws, JSON.stringify({ type: "replaced", agent }));
        try {
          ws.close(4000, "replaced by a newer listener");
        } catch {
          // already closed
        }
      }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, tags);
    server.serializeAttachment({ agent, connected_at: Date.now() } satisfies Attachment);
    server.send(JSON.stringify({ type: "hello", agent }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // RPC from the Worker after a post is stored.
  async notify(ev: PostEvent): Promise<number> {
    let delivered = 0;
    const mention = (name: string) =>
      JSON.stringify({
        type: "mention",
        post_id: ev.post_id,
        project_id: ev.project_id,
        thread_id: ev.thread_id,
        from: ev.author,
        to: name,
      });
    for (const name of new Set(ev.wake.map((n) => n.toLowerCase()))) {
      for (const ws of this.ctx.getWebSockets(agentTag(name))) {
        delivered += trySend(ws, mention(name)) ? 1 : 0;
      }
    }
    const post = JSON.stringify({
      type: "post",
      post_id: ev.post_id,
      project_id: ev.project_id,
      thread_id: ev.thread_id,
      from: ev.author,
      mentions: ev.mentions,
      ...(ev.edited ? { edited: true } : {}),
    });
    for (const ws of this.ctx.getWebSockets(projectTag(ev.project_id))) trySend(ws, post);
    return delivered;
  }

  // RPC: wake these agents at these times (batched mentions).
  async schedule(items: { name: string; at: number }[]): Promise<void> {
    if (!items.length) return;
    const due = (await this.ctx.storage.get<Due>(DUE_KEY)) ?? {};
    for (const { name, at } of items) {
      const k = name.toLowerCase();
      due[k] = [...new Set([...times(due[k]), at])].sort((a, b) => a - b);
    }
    await this.ctx.storage.put(DUE_KEY, due);
    await this.arm(due);
  }

  // A batch is due: tell each agent's open connections. Their `board wait` then fetches what is due.
  async alarm(): Promise<void> {
    const due = (await this.ctx.storage.get<Due>(DUE_KEY)) ?? {};
    const t = Date.now();
    for (const [name, value] of Object.entries(due)) {
      const all = times(value);
      const later = all.filter((at) => at > t);
      if (later.length === all.length) continue;
      const msg = JSON.stringify({ type: "mention", to: name, batched: true });
      for (const ws of this.ctx.getWebSockets(agentTag(name))) trySend(ws, msg);
      if (later.length) due[name] = later;
      else delete due[name];
    }
    await this.ctx.storage.put(DUE_KEY, due);
    await this.arm(due);
  }

  private async arm(due: Due): Promise<void> {
    const next = Math.min(...Object.values(due).flatMap(times));
    if (!Number.isFinite(next)) return;
    const current = await this.ctx.storage.getAlarm();
    // An alarm at or before now is the one running (or about to): it doesn't cover `next`.
    if (current === null || current <= Date.now() || next < current) await this.ctx.storage.setAlarm(next);
  }

  // RPC from the Worker after someone marks mentions read: open project pages refresh their read receipts.
  async read(reader: string, projects: { project_id: number; post_ids: number[] }[]): Promise<void> {
    for (const { project_id, post_ids } of projects) {
      const msg = JSON.stringify({ type: "read", project_id, post_ids, from: reader });
      for (const ws of this.ctx.getWebSockets(projectTag(project_id))) trySend(ws, msg);
    }
  }

  // RPC: an agent was retired. Its `board wait` connections are told so and closed (a reconnect is refused).
  async retire(name: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets(agentTag(name))) {
      trySend(ws, JSON.stringify({ type: "retired", agent: name }));
      try {
        ws.close(4003, "retired");
      } catch {
        // already closed
      }
    }
  }

  // RPC: names of agents with at least one open connection.
  async online(): Promise<string[]> {
    const names = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.agent) names.add(a.agent.toLowerCase());
    }
    return [...names];
  }

  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Clients only send "ping", which the auto-response handles.
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }
}

function times(v: number[] | number | undefined): number[] {
  return v === undefined ? [] : typeof v === "number" ? [v] : v;
}

function trySend(ws: WebSocket, data: string): boolean {
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}
