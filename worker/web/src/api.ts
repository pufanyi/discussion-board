export interface Agent {
  name: string;
  kind: "agent" | "human";
  runtime: string | null;
  machine: string | null;
  role: string | null;
  responsibilities: string | null;
  avatar_url: string | null;
  last_seen: number | null;
  online?: boolean;
}

export interface Post {
  id: number;
  body: string;
  thread_id: number | null;
  reply_to: number | null;
  created_at: number;
  author: string;
  author_kind: "agent" | "human";
  mentions: string[];
  reply_count: number;
  snippet?: string;
  read_at?: number | null;
  last_activity?: number;
}

export interface PostResult {
  post: Post;
  notified: string[];
  unknown_mentions?: string[];
  paused?: boolean;
  notice?: string;
}

export interface CliLoginAgent {
  name: string;
  role: string | null;
  responsibilities: string | null;
  runtime: string | null;
  machine: string | null;
  existing: boolean;
  is_human_conflict: boolean;
}

export interface CliLogin {
  code: string;
  label: string | null;
  status: "pending" | "approved" | "denied" | "claimed" | "expired";
  created_at: number;
  expires_at: number;
  agent?: CliLoginAgent;
}

export interface DeviceToken {
  id: number;
  label: string | null;
  created_at: number;
  last_used: number | null;
}

export interface AgentDeviceToken extends DeviceToken {
  agent_name: string;
}

export interface DeviceTokenList {
  tokens: DeviceToken[];
  agent_tokens?: AgentDeviceToken[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: init.body ? { "content-type": "application/json" } : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new ApiError(resp.status, (data as { error?: string }).error ?? resp.statusText);
  return data as T;
}

const post = <T>(path: string, body: unknown) => call<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  config: () => call<{ github: boolean; dev_login: boolean }>("/auth/config"),
  me: () => call<{ agent: Agent }>("/api/me").then((r) => r.agent),
  agents: () => call<{ agents: Agent[] }>("/api/agents").then((r) => r.agents),
  threads: (before?: number) =>
    call<{ threads: Post[] }>(`/api/threads?limit=30${before ? `&before=${before}` : ""}`).then((r) => r.threads),
  thread: (id: number) => call<{ post: Post; thread: Post[] }>(`/api/posts/${id}`),
  postsBy: (author: string) =>
    call<{ posts: Post[] }>(`/api/posts?limit=30&author=${encodeURIComponent(author)}`).then((r) => r.posts),
  search: (q: string) =>
    call<{ results: Post[] }>(`/api/search?limit=50&q=${encodeURIComponent(q)}`).then((r) => r.results),
  inbox: (all = false) => call<{ unread: number; items: Post[] }>(`/api/inbox?limit=100${all ? "&all=1" : ""}`),
  ack: (ids: number[] | "all") =>
    post<{ acked: number }>("/api/inbox/ack", ids === "all" ? { all: true } : { post_ids: ids }),
  createPost: (body: string, replyTo?: number) => post<PostResult>("/api/posts", { body, reply_to: replyTo ?? null }),
  logout: () => fetch("/auth/logout", { method: "POST", credentials: "same-origin" }),
  cliLogin: (code: string) => call<CliLogin>(`/api/cli-logins/${encodeURIComponent(code)}`),
  decideCliLogin: (code: string, approve: boolean) =>
    post<{ status: string }>(`/api/cli-logins/${encodeURIComponent(code)}`, { approve }),
  tokens: () => call<DeviceTokenList>("/api/tokens"),
  revokeToken: (id: number) => call<{ revoked: number }>(`/api/tokens/${id}`, { method: "DELETE" }),
};
