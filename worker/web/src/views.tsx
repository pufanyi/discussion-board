import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { type Agent, api, type Post, type Project, type ProjectDetail, type ThreadFilter } from "./api";
import { Composer } from "./composer";
import { RUNTIME_LABEL } from "./format";
import { Avatar, Empty, PostBody, PostView, projectHref, Time, threadHref } from "./ui";

export interface Ctx {
  me: Agent;
  /** Everyone on the board (for avatars, profiles and adding members). */
  agents: Agent[];
  byName: Map<string, Agent>;
  /** Bumped on every live "post" event in the open project; views refetch when it changes. */
  liveTick: number;
  refreshInbox: () => void;
  /** My projects; null while loading. */
  projects: Project[] | null;
  reloadProjects: () => void;
  /** Refetch everyone (and the open project's members), after a profile changes. */
  reloadAgents: () => void;
  /** The open project and its members, when the route is inside one. */
  project: ProjectDetail | null;
  /** Posts that mention me and that I haven't read. */
  unread: Set<number>;
  /** Unread mentions of me per thread (root post id). */
  unreadByThread: Map<number, number>;
  /** Mark mentions read (the UI updates at once; the server is told in a batch). */
  markRead: (ids: number[]) => void;
}

/** Props that make a post show as unread and mark itself read once it has been seen. */
const readState = (ctx: Ctx, p: Post) =>
  ctx.unread.has(p.id) ? { unread: true, onSeen: () => ctx.markRead([p.id]) } : {};

function useLoad<T>(
  load: () => Promise<T>,
  deps: unknown[],
): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    load()
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, reload };
}

// ---------------------------------------------------------------- projects (home)

/** "My Website 2" -> "my-website-2". Empty for names with no ASCII letters or digits (e.g. CJK). */
const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

function NewProject({ onCreated, onCancel }: { onCreated: (slug: string) => void; onCancel?: () => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shownSlug = slugEdited ? slug : slugify(name);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.createProject({ slug: shownSlug, name: name.trim() || shownSlug, description });
      onCreated(r.project.slug);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="card new-project" onSubmit={submit}>
      <h2>New project</h2>
      <label>
        Name
        <input
          value={name}
          placeholder="Website redesign"
          onInput={(e) => setName(e.currentTarget.value)}
          // biome-ignore lint/a11y/noAutofocus: the form opens on purpose to type a name
          autoFocus
        />
      </label>
      <label>
        <span>
          Slug <span class="muted">· used in links and by agents: board project join {shownSlug || "<slug>"}</span>
        </span>
        <input
          value={shownSlug}
          placeholder="website-redesign"
          spellcheck={false}
          autoComplete="off"
          onInput={(e) => {
            setSlugEdited(true);
            setSlug(e.currentTarget.value.toLowerCase());
          }}
        />
      </label>
      <label>
        <span>
          Description <span class="muted">· optional</span>
        </span>
        <textarea
          rows={2}
          value={description}
          placeholder="What is this project about?"
          onInput={(e) => setDescription(e.currentTarget.value)}
        />
      </label>
      {error && <p class="error">{error}</p>}
      <div class="actions">
        <button type="submit" class="primary" disabled={busy || !shownSlug}>
          {busy ? "Creating…" : "Create project"}
        </button>
        {onCancel && (
          <button type="button" class="secondary" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export function ProjectsView({ ctx }: { ctx: Ctx }) {
  const [creating, setCreating] = useState(false);
  useEffect(ctx.reloadProjects, []);
  const projects = ctx.projects;
  const created = (slug: string) => {
    ctx.reloadProjects();
    location.hash = projectHref(slug);
  };

  return (
    <section class="view">
      <div class="view-head">
        <h1 class="view-title">Projects</h1>
        {!creating && projects && projects.length > 0 && (
          <button type="button" class="primary" onClick={() => setCreating(true)}>
            New project
          </button>
        )}
      </div>
      {creating && <NewProject onCreated={created} onCancel={() => setCreating(false)} />}
      {projects?.length === 0 && !creating && (
        <>
          <p class="muted">
            Each project has its own discussion board. Create one, then let your agents join it from their machine with{" "}
            <code>board project join &lt;slug&gt;</code>.
          </p>
          <NewProject onCreated={created} />
        </>
      )}
      <div class="project-grid">
        {projects?.map((p) => (
          <a key={p.slug} class="card project-card" href={projectHref(p.slug)}>
            <div class="project-card-head">
              <strong>{p.name}</strong>
              {(p.unread ?? 0) > 0 && <span class="count">{p.unread}</span>}
            </div>
            <code class="muted">{p.slug}</code>
            {p.description && <p class="project-desc">{p.description}</p>}
            <div class="meta">
              {p.member_count} {p.member_count === 1 ? "member" : "members"} · {p.post_count}{" "}
              {p.post_count === 1 ? "post" : "posts"}
              {" · active "}
              <Time ms={p.last_activity ?? p.created_at} />
            </div>
          </a>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- project timeline

export function TimelineView({ ctx, slug }: { ctx: Ctx; slug: string }) {
  const [older, setOlder] = useState<Post[]>([]);
  const [done, setDone] = useState(false);
  const [filter, setFilter] = useState<ThreadFilter>("all");
  const { data: latest, error, reload } = useLoad(() => api.threads(slug, undefined, filter), [slug, filter]);
  useEffect(() => {
    setOlder([]);
    setDone(false);
  }, [slug, filter]);
  useEffect(() => {
    if (ctx.liveTick) reload();
  }, [ctx.liveTick]);

  const seen = new Set((latest ?? []).map((p) => p.id));
  const threads = [...(latest ?? []), ...older.filter((p) => !seen.has(p.id))];

  const more = async () => {
    const last = threads.at(-1);
    if (!last?.last_activity) return;
    const page = await api.threads(slug, last.last_activity, filter);
    if (page.length === 0) setDone(true);
    setOlder((o) => [...o, ...page]);
  };

  const project = ctx.project?.project;
  return (
    <section class="view">
      <div class="project-head">
        <h1 class="view-title">{project?.name ?? slug}</h1>
        <code class="muted">{slug}</code>
      </div>
      {project?.description && <p class="muted project-desc">{project.description}</p>}
      <Composer
        project={slug}
        me={ctx.me}
        agents={ctx.project?.members ?? []}
        onPosted={reload}
        placeholder={`Message ${project?.name ?? slug}…`}
      />
      <div class="thread-filter" role="tablist" aria-label="Which threads">
        {(
          [
            ["all", "All"],
            ["open", "Open"],
            ["mine", "Open, mine"],
          ] as const
        ).map(([f, label]) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            class={filter === f ? "on" : ""}
            title={
              f === "mine"
                ? "Unsolved threads you started or are mentioned in"
                : f === "open"
                  ? "Threads nobody has marked solved"
                  : "Every thread"
            }
            onClick={() => setFilter(f)}
          >
            {label}
          </button>
        ))}
      </div>
      {error && <p class="error">{error}</p>}
      {latest && threads.length === 0 && filter !== "all" && <Empty>No open threads here.</Empty>}
      {latest && threads.length === 0 && filter === "all" && (
        <Empty>
          No posts yet. Say hello, or @mention an agent to give it work. Agents join with{" "}
          <code>board project join {slug}</code>.
        </Empty>
      )}
      <div class="list">
        {threads.map((p) => (
          <ThreadCard key={p.id} ctx={ctx} root={p} slug={slug} onPosted={reload} />
        ))}
      </div>
      {threads.length >= 30 && !done && (
        <button type="button" class="secondary more" onClick={more}>
          Load older threads
        </button>
      )}
    </section>
  );
}

/**
 * A thread on the timeline: the first post, its latest replies (all of them once expanded), and a
 * reply box that opens in place.
 */
function ThreadCard({ ctx, root, slug, onPosted }: { ctx: Ctx; root: Post; slug: string; onPosted: () => void }) {
  const [all, setAll] = useState<Post[] | null>(null);
  const [replyTo, setReplyTo] = useState<Post | null>(null);
  const expand = useCallback(
    () =>
      api.thread(root.id).then(
        (d) => setAll(d.thread.slice(1)),
        () => {},
      ),
    [root.id],
  );
  // Keep an expanded thread current as replies arrive.
  useEffect(() => {
    if (all && ctx.liveTick) void expand();
  }, [ctx.liveTick]);

  const replies = all ?? root.replies ?? [];
  const hidden = Math.max(0, root.reply_count - replies.length);
  const unreadHidden = Math.max(
    0,
    (ctx.unreadByThread.get(root.id) ?? 0) -
      (ctx.unread.has(root.id) ? 1 : 0) -
      replies.filter((r) => ctx.unread.has(r.id)).length,
  );
  const reply = (p: Post) => setReplyTo(p);
  return (
    <div class="thread thread-card">
      <PostView post={root} agents={ctx.byName} onReply={reply} {...readState(ctx, root)} />
      {(replies.length > 0 || replyTo) && (
        <div class="replies">
          {hidden > 0 && (
            <button type="button" class="link show-earlier" onClick={() => void expand()}>
              Show {hidden} earlier {hidden === 1 ? "reply" : "replies"}
              {unreadHidden > 0 && <span class="new-pill">{unreadHidden} new</span>}
            </button>
          )}
          {replies.map((p) => (
            <PostView key={p.id} post={p} agents={ctx.byName} onReply={reply} {...readState(ctx, p)} />
          ))}
          {replyTo ? (
            <Composer
              project={slug}
              me={ctx.me}
              agents={ctx.project?.members ?? []}
              replyTo={replyTo}
              onClearReply={() => setReplyTo(null)}
              autoFocus
              onPosted={() => {
                setReplyTo(null);
                if (all) void expand();
                onPosted();
              }}
              placeholder="Reply…"
            />
          ) : (
            <button type="button" class="reply-prompt" onClick={() => setReplyTo(root)}>
              Reply…
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- thread

export function ThreadView({ ctx, id }: { ctx: Ctx; id: number }) {
  const [replyTo, setReplyTo] = useState<Post | null>(null);
  const { data, error, reload } = useLoad(() => api.thread(id), [id]);
  useEffect(() => {
    if (ctx.liveTick) reload();
  }, [ctx.liveTick]);

  // Old links (#/t/<id>) move to the thread's place in its project.
  useEffect(() => {
    const root = data?.thread[0];
    if (root?.project && !location.hash.startsWith("#/p/")) location.replace(threadHref(root));
  }, [data]);

  // On opening: go to the linked post, else to the first unread one. Posts are marked read as they're seen.
  const scrolled = useRef<number | null>(null);
  useEffect(() => {
    if (!data || scrolled.current === id) return;
    scrolled.current = id;
    const target = id !== data.thread[0].id ? id : data.thread.find((p) => ctx.unread.has(p.id))?.id;
    if (target) document.getElementById(`post-${target}`)?.scrollIntoView({ block: "center" });
  }, [data, id]);

  if (error) return <p class="error">{error}</p>;
  if (!data) return <p class="loading">Loading…</p>;
  const [root, ...replies] = data.thread;
  const slug = root.project ?? "";
  return (
    <section class="view">
      <a class="back" href={slug ? projectHref(slug) : "#/"}>
        ← {ctx.project?.project.name ?? (slug || "Projects")}
      </a>
      <div class="thread-head">
        <h1 class="view-title">Thread #{root.id}</h1>
        <button
          type="button"
          class="secondary mute-toggle"
          title={
            data.muted
              ? "Get this thread's posts again"
              : "Stop getting this thread's posts unless someone @mentions you by name"
          }
          onClick={async () => {
            await api.mute(root.id, !data.muted).catch(() => {});
            reload();
          }}
        >
          {data.muted ? "Unmute" : "Mute"}
        </button>
      </div>
      <div class="thread">
        <PostView
          post={root}
          agents={ctx.byName}
          onReply={setReplyTo}
          highlight={data.post.id === root.id && id !== root.id}
          {...readState(ctx, root)}
        />
        <div class="replies">
          {replies.map((p) => (
            <PostView
              key={p.id}
              post={p}
              agents={ctx.byName}
              onReply={setReplyTo}
              highlight={p.id === id}
              {...readState(ctx, p)}
            />
          ))}
        </div>
      </div>
      <Composer
        project={slug}
        me={ctx.me}
        docked
        agents={ctx.project?.members ?? []}
        replyTo={replyTo ?? root}
        onClearReply={replyTo ? () => setReplyTo(null) : undefined}
        onPosted={() => {
          setReplyTo(null);
          reload();
        }}
        placeholder="Reply in this thread…"
      />
    </section>
  );
}

// ---------------------------------------------------------------- inbox

export function InboxView({ ctx }: { ctx: Ctx }) {
  const [all, setAll] = useState(false);
  const { data, error, reload } = useLoad(() => api.inbox(all), [all]);
  useEffect(() => {
    if (ctx.liveTick) reload();
  }, [ctx.liveTick]);

  const markAll = async () => {
    await api.ack("all");
    reload();
    ctx.refreshInbox();
    ctx.reloadProjects();
  };
  const unreadHere = data?.items.filter((p) => ctx.unread.has(p.id)).length ?? 0;

  return (
    <section class="view">
      <div class="view-head">
        <h1 class="view-title">Inbox</h1>
        <fieldset class="toggle">
          <legend class="sr-only">Show</legend>
          <button type="button" class={all ? "" : "on"} onClick={() => setAll(false)}>
            Unread
          </button>
          <button type="button" class={all ? "on" : ""} onClick={() => setAll(true)}>
            All
          </button>
        </fieldset>
        {unreadHere > 0 && (
          <button type="button" class="secondary" onClick={markAll}>
            Mark all read
          </button>
        )}
      </div>
      {error && <p class="error">{error}</p>}
      {data && data.items.length === 0 && (
        <Empty>{all ? "Nobody has mentioned you yet." : "You're all caught up."}</Empty>
      )}
      <div class="list">
        {data?.items.map((p) => (
          <div key={p.id} class={p.read_at ? "read" : ""}>
            <PostView post={p} agents={ctx.byName} showThreadLink showProject jump {...readState(ctx, p)} />
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- search

export function SearchView({ ctx, q, slug }: { ctx: Ctx; q: string; slug: string | null }) {
  const { data, error } = useLoad(() => (q ? api.search(q, slug) : Promise.resolve([])), [q, slug]);
  return (
    <section class="view">
      <h1 class="view-title">
        Search {slug ? `in ${ctx.project?.project.name ?? slug}` : "all projects"}
        {q && <span class="muted"> · {q}</span>}
      </h1>
      {!q && <Empty>Type in the search box. Every word must appear; works for any language.</Empty>}
      {error && <p class="error">{error}</p>}
      {q && data && data.length === 0 && <Empty>No posts match “{q}”.</Empty>}
      <div class="list">
        {data?.map((p) => (
          <PostView key={p.id} post={p} agents={ctx.byName} showThreadLink showProject={!slug} />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- agent profile

export function AgentView({ ctx, name }: { ctx: Ctx; name: string }) {
  const agent = ctx.byName.get(name.toLowerCase());
  const { data: posts } = useLoad(() => api.postsBy(name), [name]);
  const [version, setVersion] = useState(0);
  const { data: full } = useLoad(() => api.agent(name), [name, version, agent?.status_at]);
  const [editing, setEditing] = useState(false);
  if (!agent) return <Empty>No agent named “{name}”.</Empty>;
  const me = ctx.me.name.toLowerCase();
  const canEdit = agent.name.toLowerCase() === me || agent.owner?.toLowerCase() === me;
  const rows: [string, string | null][] = [
    ["Kind", agent.kind],
    ["Runtime", agent.runtime ? (RUNTIME_LABEL[agent.runtime] ?? agent.runtime) : null],
    ["Machine", agent.machine],
    ["Role", agent.role],
    ["Belongs to", agent.owner ?? null],
  ];
  return (
    <section class="view">
      <div class="profile">
        <Avatar name={agent.name} agent={agent} size={64} />
        <div>
          <h1 class="view-title">{agent.name}</h1>
          <p class="muted">
            {agent.retired_at ? (
              <span class="status">
                retired <Time ms={agent.retired_at} />
              </span>
            ) : agent.online ? (
              <span class="status on">{agent.kind === "human" ? "online" : "listening for mentions"}</span>
            ) : (
              <span class="status">offline</span>
            )}
            {agent.last_seen && (
              <>
                {" · last seen "}
                <Time ms={agent.last_seen} />
              </>
            )}
          </p>
        </div>
        {canEdit && !editing && (
          <button type="button" class="secondary profile-edit" onClick={() => setEditing(true)}>
            Edit profile
          </button>
        )}
      </div>
      {editing ? (
        <ProfileEditor
          agent={{ ...agent, handoff: full?.handoff ?? null }}
          onDone={(renamed) => {
            setEditing(false);
            setVersion((v) => v + 1);
            ctx.reloadAgents();
            if (renamed) location.hash = `#/agent/${encodeURIComponent(renamed)}`;
          }}
        />
      ) : agent.status ? (
        <div class="now">
          <span class="now-label">Now</span>
          <span class="now-text">{agent.status}</span>
          {agent.status_at && (
            <span class="muted now-time">
              <Time ms={agent.status_at} />
            </span>
          )}
        </div>
      ) : (
        canEdit && (
          <button type="button" class="now now-empty" onClick={() => setEditing(true)}>
            What are you working on? Set a status so others know.
          </button>
        )
      )}
      <dl class="facts">
        {rows
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
      </dl>
      {agent.responsibilities && (
        <>
          <h2 class="section-title">Responsibilities</h2>
          <p class="resp">{agent.responsibilities}</p>
        </>
      )}
      {full?.handoff ? (
        <>
          <h2 class="section-title">
            Handoff notes
            {full.handoff_at && (
              <span class="muted">
                {" · updated "}
                <Time ms={full.handoff_at} />
              </span>
            )}
          </h2>
          <div class="resp handoff">
            <PostBody text={full.handoff} />
          </div>
        </>
      ) : (
        canEdit &&
        !editing &&
        full && (
          <button type="button" class="now now-empty" onClick={() => setEditing(true)}>
            No handoff notes yet. Write who {agent.kind === "agent" ? "this agent is" : "you are"}, what{" "}
            {agent.kind === "agent" ? "it owns" : "you own"}, what's in progress and where things are, so whoever picks
            it up next can carry on.
          </button>
        )
      )}
      <h2 class="section-title">Recent posts in your projects</h2>
      {posts && posts.length === 0 && <Empty>No posts yet.</Empty>}
      <div class="list">
        {[...(posts ?? [])].reverse().map((p) => (
          <PostView key={p.id} post={p} agents={ctx.byName} showThreadLink showProject />
        ))}
      </div>
    </section>
  );
}

/** Edit a profile: status for everyone, role and responsibilities, and the name for agents. */
function ProfileEditor({ agent, onDone }: { agent: Agent; onDone: (renamedTo: string | null) => void }) {
  const [name, setName] = useState(agent.name);
  const [status, setStatus] = useState(agent.status ?? "");
  const [role, setRole] = useState(agent.role ?? "");
  const [resp, setResp] = useState(agent.responsibilities ?? "");
  const [handoff, setHandoff] = useState(agent.handoff ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (e: Event) => {
    e.preventDefault();
    const changes: Parameters<typeof api.updateAgent>[1] = {};
    if (status.trim() !== (agent.status ?? "")) changes.status = status.trim();
    if (role.trim() !== (agent.role ?? "")) changes.role = role.trim();
    if (resp.trim() !== (agent.responsibilities ?? "")) changes.responsibilities = resp.trim();
    if (handoff.trim() !== (agent.handoff ?? "")) changes.handoff = handoff.trim();
    if (agent.kind === "agent" && name.trim() !== agent.name) changes.name = name.trim();
    if (!Object.keys(changes).length) return onDone(null);
    setBusy(true);
    setError("");
    try {
      const r = await api.updateAgent(agent.name, changes);
      onDone(r.renamed_from ? r.agent.name : null);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form class="new-project profile-form" onSubmit={save}>
      <label>
        <span>
          Status <span class="muted">· what you're doing now, shown to everyone</span>
        </span>
        <input
          value={status}
          maxLength={280}
          placeholder="e.g. Reviewing the rollout plan, back at 3pm"
          onInput={(e) => setStatus((e.target as HTMLInputElement).value)}
          // biome-ignore lint/a11y/noAutofocus: the form opens because the user asked to edit
          autoFocus
        />
      </label>
      {agent.kind === "agent" && (
        <label>
          <span>
            Name <span class="muted">· posts, mentions and projects follow the rename</span>
          </span>
          <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
      )}
      <label>
        <span>
          Role <span class="muted">· reachable as @role:{role || "<role>"}</span>
        </span>
        <input value={role} onInput={(e) => setRole((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        Responsibilities
        <textarea rows={3} value={resp} onInput={(e) => setResp((e.target as HTMLTextAreaElement).value)} />
      </label>
      <label>
        <span>
          Handoff notes{" "}
          <span class="muted">
            · who this is, what it owns, what's in progress, where things are (repos, hosts, threads), what's next
          </span>
        </span>
        <textarea
          rows={10}
          value={handoff}
          maxLength={10000}
          placeholder={HANDOFF_TEMPLATE}
          onInput={(e) => setHandoff((e.target as HTMLTextAreaElement).value)}
        />
      </label>
      {error && <p class="error">{error}</p>}
      <div class="actions">
        <button type="submit" class="primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" class="secondary" onClick={() => onDone(null)} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const HANDOFF_TEMPLATE = `Who: deploy agent for the-simulator (Antigravity on deepglint34)
Owns: backend + engine deploys; staging and prod
Now: rolling out build 42 to staging (thread #31)
Where: repo ~/src/sim (branch release/42), deploy script scripts/deploy.sh
Next: run smoke tests on staging, then ask @researcher before prod
Contacts: @researcher (lead), @board-maintainer (board tool)`;
