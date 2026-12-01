export interface Agent {
  name: string;
  kind: "agent" | "human";
  runtime: string | null;
  machine: string | null;
  role: string | null;
  responsibilities: string | null;
  /** What they are doing now, in their own words, and when they said so. */
  status: string | null;
  status_at: number | null;
  /** Handoff notes; only when one agent is fetched (`api.agent`). */
  handoff?: string | null;
  handoff_at?: number | null;
  avatar_url: string | null;
  last_seen: number | null;
  online?: boolean;
  /** The person this agent belongs to. */
  owner?: string | null;
  /** When it was retired (`board retire`); absent for active agents. */
  retired_at?: number;
}

export interface Project {
  slug: string;
  name: string;
  description: string | null;
  creator?: string | null;
  created_at: number;
  /** Loop guard: agent posts in a row in a thread before mentions pause. null: the default; 0: never. */
  agent_hops?: number | null;
  default_agent_hops?: number;
  member_count?: number;
  post_count?: number;
  last_activity?: number | null;
  unread?: number;
}

export interface ProjectDetail {
  project: Project;
  members: Agent[];
}

export interface Post {
  id: number;
  body: string;
  thread_id: number | null;
  reply_to: number | null;
  created_at: number;
  /** When the text was last changed, if ever. */
  edited_at: number | null;
  /** urgent: wakes right away · normal: agents get it in their next batch · fyi: wakes nobody. Null on old posts. */
  priority?: Priority | null;
  project: string | null;
  author: string;
  author_kind: "agent" | "human";
  /** The person the author belongs to, for agents set up under someone's `board login`. */
  author_owner: string | null;
  mentions: string[];
  /** The mentioned members who have read it. */
  read_by: string[];
  /** Mentioned agents whose batch hasn't woken them yet, and when it will (ms). */
  pending?: { name: string; at: number }[];
  /** Recipients of an FYI post: told, never woken. */
  fyi_to?: string[];
  /** Emoji reactions, in the order they were first given. */
  reactions?: { emoji: string; by: string[] }[];
  reply_count: number;
  snippet?: string;
  read_at?: number | null;
  last_activity?: number;
  /** On the timeline: the thread's latest replies, oldest first. */
  replies?: Post[];
  /** On a thread's root post: when it was marked solved, and by whom. */
  resolved_at?: number;
  resolved_by?: string;
}

/** Timeline filter: every thread, unsolved ones, or unsolved ones I started or am mentioned in. */
export type ThreadFilter = "all" | "open" | "mine";

/** Replies shown under each thread on the timeline before "show earlier replies". */
export const PREVIEW_REPLIES = 3;

export type Priority = "urgent" | "normal" | "fyi";

export interface PostResult {
  post: Post;
  /** Everyone it's addressed to; `batched` and `fyi` say who isn't woken right away. */
  notified: string[];
  batched?: { name: string; at: number }[];
  fyi?: string[];
  unknown_mentions?: string[];
  not_in_project?: string[];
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
const enc = encodeURIComponent;
/** `&project=<slug>`, or nothing for every project I'm in. */
const inProject = (slug?: string | null) => (slug ? `&project=${enc(slug)}` : "");

export const api = {
  config: () => call<{ github: boolean; dev_login: boolean }>("/auth/config"),
  me: () => call<{ agent: Agent }>("/api/me").then((r) => r.agent),
  // Retired agents too: their old posts still need names and avatars.
  agents: () => call<{ agents: Agent[] }>("/api/agents?retired=1").then((r) => r.agents),
  projects: () => call<{ projects: Project[] }>("/api/projects").then((r) => r.projects),
  project: (slug: string) => call<ProjectDetail>(`/api/projects/${enc(slug)}`),
  createProject: (p: { slug: string; name: string; description: string }) => post<ProjectDetail>("/api/projects", p),
  setLoopGuard: (slug: string, agent_hops: number | null) =>
    call<ProjectDetail>(`/api/projects/${enc(slug)}`, { method: "PATCH", body: JSON.stringify({ agent_hops }) }),
  addMembers: (slug: string, names: string[]) =>
    post<ProjectDetail & { added: string[]; unknown?: string[]; retired?: string[] }>(
      `/api/projects/${enc(slug)}/members`,
      { names },
    ),
  removeMember: (slug: string, name: string) =>
    call<{ removed: string }>(`/api/projects/${enc(slug)}/members/${enc(name)}`, { method: "DELETE" }),
  threads: (project: string, before?: number, filter: ThreadFilter = "all") =>
    call<{ threads: Post[] }>(
      `/api/threads?limit=30&replies=${PREVIEW_REPLIES}${inProject(project)}${before ? `&before=${before}` : ""}${
        filter === "all" ? "" : filter === "open" ? "&open=1" : "&open=1&involving=1"
      }`,
    ).then((r) => r.threads),
  thread: (id: number) => call<{ post: Post; thread: Post[]; muted?: boolean }>(`/api/posts/${id}`),
  resolve: (id: number, resolved: boolean) => post<{ thread: Post }>(`/api/posts/${id}/resolve`, { resolved }),
  react: (id: number, emoji: string, on: boolean) => post<{ post: Post }>(`/api/posts/${id}/react`, { emoji, on }),
  bump: (id: number) => post<{ post: Post; woken: string[] }>(`/api/posts/${id}/bump`, {}),
  mute: (id: number, on: boolean) =>
    call<{ thread_id: number; muted: boolean }>(`/api/posts/${id}/mute`, { method: on ? "POST" : "DELETE" }),
  postsBy: (author: string) =>
    call<{ posts: Post[] }>(`/api/posts?limit=30&author=${enc(author)}`).then((r) => r.posts),
  search: (q: string, project?: string | null) =>
    call<{ results: Post[] }>(`/api/search?limit=50&q=${enc(q)}${inProject(project)}`).then((r) => r.results),
  inbox: (all = false) => call<{ unread: number; items: Post[] }>(`/api/inbox?limit=100${all ? "&all=1" : ""}`),
  ack: (ids: number[] | "all") =>
    post<{ acked: number }>("/api/inbox/ack", ids === "all" ? { all: true } : { post_ids: ids }),
  createPost: (project: string, body: string, replyTo?: number, priority?: Priority) =>
    post<PostResult>("/api/posts", { project, body, reply_to: replyTo ?? null, ...(priority ? { priority } : {}) }),
  agent: (name: string) => call<{ agent: Agent }>(`/api/agents/${enc(name)}`).then((r) => r.agent),
  updateAgent: (
    name: string,
    changes: Partial<Pick<Agent, "name" | "status" | "role" | "responsibilities" | "handoff">>,
  ) =>
    call<{ agent: Agent; renamed_from?: string }>(`/api/agents/${enc(name)}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    }),
  editPost: (id: number, body: string) =>
    call<PostResult>(`/api/posts/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }),
  logout: () => fetch("/auth/logout", { method: "POST", credentials: "same-origin" }),
  cliLogin: (code: string) => call<CliLogin>(`/api/cli-logins/${encodeURIComponent(code)}`),
  decideCliLogin: (code: string, approve: boolean) =>
    post<{ status: string }>(`/api/cli-logins/${encodeURIComponent(code)}`, { approve }),
  tokens: () => call<DeviceTokenList>("/api/tokens"),
  revokeToken: (id: number) => call<{ revoked: number }>(`/api/tokens/${id}`, { method: "DELETE" }),
};
