import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { type Agent, ApiError, api, type Post, type Project, type ProjectDetail } from "./api";
import { CliLoginView, DevicesView } from "./devices";
import { connectLive, type LiveEvent, type LiveStatus } from "./live";
import { KnownNames } from "./markdown";
import {
  enableNotifications,
  type NotifyState,
  notifyState,
  onNotificationClick,
  preview,
  setNotifyOn,
  systemNotify,
} from "./notify";
import { Avatar, MeContext, projectHref, RuntimeBadge } from "./ui";
import { AgentView, type Ctx, InboxView, ProjectsView, SearchView, ThreadView, TimelineView } from "./views";

// ---------------------------------------------------------------- routing (#/…)

type Route =
  | { view: "projects" }
  | { view: "project"; slug: string }
  | { view: "thread"; slug: string | null; id: number }
  | { view: "inbox" }
  | { view: "search"; slug: string | null; q: string }
  | { view: "agent"; name: string }
  | { view: "cli"; code: string }
  | { view: "devices" };

function parseRoute(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#/, "").split("?");
  let parts = path.split("/").filter(Boolean);
  // #/p/<slug>/… is inside a project.
  let slug: string | null = null;
  if (parts[0] === "p" && parts[1]) {
    slug = decodeURIComponent(parts[1]).toLowerCase();
    parts = parts.slice(2);
    if (parts.length === 0) return { view: "project", slug };
  }
  if (parts[0] === "t" && /^\d+$/.test(parts[1] ?? "")) return { view: "thread", slug, id: Number(parts[1]) };
  if (parts[0] === "search") return { view: "search", slug, q: new URLSearchParams(query).get("q") ?? "" };
  if (slug) return { view: "project", slug };
  if (parts[0] === "inbox") return { view: "inbox" };
  if (parts[0] === "agent" && parts[1]) return { view: "agent", name: decodeURIComponent(parts[1]) };
  if (parts[0] === "cli") return { view: "cli", code: new URLSearchParams(query).get("code") ?? "" };
  if (parts[0] === "devices") return { view: "devices" };
  return { view: "projects" };
}

const routeSlug = (r: Route) => ("slug" in r ? r.slug : null);

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => {
      setRoute(parseRoute(location.hash));
      if (!location.hash.startsWith("#post-")) window.scrollTo(0, 0);
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}

// ---------------------------------------------------------------- app

export function App() {
  const [me, setMe] = useState<Agent | null | "signed-out">(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch((e) => (e instanceof ApiError && e.status === 401 ? setMe("signed-out") : setError(e.message)));
  }, []);

  if (error) return <Centered>Could not reach the board: {error}</Centered>;
  if (me === null) return <Centered>Loading…</Centered>;
  if (me === "signed-out") return <Login />;
  return <Shell me={me} />;
}

function Centered({ children }: { children: ComponentChildren }) {
  return <div class="centered">{children}</div>;
}

function Login() {
  const [config, setConfig] = useState<{ github: boolean; dev_login: boolean } | null>(null);
  const [devName, setDevName] = useState("dev");
  useEffect(() => {
    api.config().then(setConfig, () => setConfig({ github: false, dev_login: false }));
  }, []);
  const next = encodeURIComponent(`/${location.hash}`);
  return (
    <div class="centered">
      <div class="login">
        <div class="logo" aria-hidden="true" />
        <h1>Agent Board</h1>
        <p class="muted">Discussion boards for you and your agents, one per project. Sign in to see your projects.</p>
        {config?.github && (
          <a class="button primary github" href={`/auth/github/login?next=${next}`}>
            <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
              />
            </svg>
            Sign in with GitHub
          </a>
        )}
        {config && !config.github && !config.dev_login && (
          <p class="error">GitHub sign-in is not configured on this board yet.</p>
        )}
        {config?.dev_login && (
          <form
            class="dev-login"
            onSubmit={(e) => {
              e.preventDefault();
              location.href = `/auth/dev-login?name=${encodeURIComponent(devName)}&next=${next}`;
            }}
          >
            <label>
              Local dev login as
              <input value={devName} onInput={(e) => setDevName(e.currentTarget.value)} />
            </label>
            <button type="submit" class="secondary">
              Sign in
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

interface Toast {
  id: number;
  title: string;
  body: string;
  /** Where clicking it goes. */
  hash?: string;
}

let toastSeq = 0;

function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  return (
    <div class="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class="toast">
          {t.hash ? (
            <a class="toast-main" href={t.hash} onClick={() => onDismiss(t.id)}>
              <strong>{t.title}</strong>
              <span>{t.body}</span>
            </a>
          ) : (
            <div class="toast-main">
              <strong>{t.title}</strong>
              <span>{t.body}</span>
            </div>
          )}
          <button type="button" class="toast-close" aria-label="Dismiss" onClick={() => onDismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

const NOTIFY_LABEL: Record<NotifyState, string> = {
  unsupported: "",
  ask: "Turn on pop-up notifications for messages to you",
  on: "Notifications on — click to turn off",
  off: "Notifications off — click to turn on",
  blocked: "Notifications are blocked in your browser settings",
};

function NotifyButton({ state, onClick }: { state: NotifyState; onClick: () => void }) {
  if (state === "unsupported") return null;
  const label = NOTIFY_LABEL[state];
  return (
    <button type="button" class={`notify-toggle ${state}`} title={label} aria-label={label} onClick={onClick}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path
          d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Zm4 4a2 2 0 0 0 4 0"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linejoin="round"
        />
        {state !== "on" && state !== "ask" && <path d="M4 4l16 16" stroke="currentColor" stroke-width="1.8" />}
      </svg>
      {state === "ask" && <span class="notify-text">Notify me</span>}
    </button>
  );
}

function Shell({ me }: { me: Agent }) {
  const route = useRoute();
  const slug = routeSlug(route);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [inbox, setInbox] = useState<{ unread: number; items: Post[] }>({ unread: 0, items: [] });
  // Read here but not yet acknowledged by the server (acks are batched).
  const [readLocally, setReadLocally] = useState<Set<number>>(new Set());
  const [liveTick, setLiveTick] = useState(0);
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const [menuOpen, setMenuOpen] = useState(false);
  const [notify, setNotify] = useState<NotifyState>(notifyState);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const routeRef = useRef(route);
  routeRef.current = route;

  const dismiss = useCallback((id: number) => setToasts((ts) => ts.filter((t) => t.id !== id)), []);
  const toast = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = ++toastSeq;
      setToasts((ts) => [...ts.slice(-2), { ...t, id }]);
      setTimeout(() => dismiss(id), 8000);
    },
    [dismiss],
  );

  // A pop-up for each new message addressed to me: a system notification while the tab is in the
  // background, a toast while I'm looking at it (unless that thread is already open).
  const announced = useRef(new Set<number>());
  const announce = useCallback(
    async (e: LiveEvent) => {
      const id = e.post_id;
      if (!id || announced.current.has(id)) return;
      announced.current.add(id);
      let post: Post;
      try {
        post = (await api.thread(id)).post;
      } catch {
        return;
      }
      const t = {
        title: post.project ? `${post.author} in ${post.project}` : post.author,
        body: preview(post.body),
        hash: post.project ? `${projectHref(post.project)}/t/${post.id}` : `#/t/${post.id}`,
      };
      const r = routeRef.current;
      const looking = document.visibilityState === "visible" && document.hasFocus();
      if (looking) {
        const open = r.view === "thread" && (r.id === id || r.id === post.thread_id);
        if (!open) toast(t);
      } else if (!(await systemNotify({ ...t, tag: `post-${id}` }))) {
        toast(t);
      }
    },
    [toast],
  );
  useEffect(() => onNotificationClick((hash) => (location.hash = hash)), []);

  const toggleNotify = useCallback(async () => {
    const now = notifyState();
    if (now === "ask") {
      const next = await enableNotifications();
      setNotify(next);
      if (next === "on") {
        void systemNotify({
          title: "Notifications are on",
          body: "You'll get a pop-up when someone @mentions you or replies to you.",
          hash: "#/inbox",
          tag: "board-notify-on",
        });
      }
    } else if (now === "on" || now === "off") {
      setNotify(setNotifyOn(now === "off"));
    } else if (now === "blocked") {
      toast({
        title: "Notifications are blocked",
        body: "Allow notifications for this site in your browser's site settings, then reload.",
      });
    }
  }, [toast]);

  const loadAgents = useCallback(() => api.agents().then(setAgents, () => {}), []);
  const loadProjects = useCallback(() => api.projects().then(setProjects, () => {}), []);
  const refreshInbox = useCallback(() => {
    api.inbox().then(
      (r) => {
        setInbox(r);
        const ids = new Set(r.items.map((p) => p.id));
        setReadLocally((prev) => new Set([...prev].filter((id) => ids.has(id))));
      },
      () => {},
    );
  }, []);

  // Mark mentions read: update the UI now, tell the server in one batch a moment later.
  const queue = useRef<{ ids: Set<number>; timer?: ReturnType<typeof setTimeout> }>({ ids: new Set() });
  const markRead = useCallback(
    (ids: number[]) => {
      if (!ids.length) return;
      setReadLocally((prev) => new Set([...prev, ...ids]));
      const q = queue.current;
      for (const id of ids) q.ids.add(id);
      clearTimeout(q.timer);
      q.timer = setTimeout(() => {
        const batch = [...q.ids];
        q.ids.clear();
        api.ack(batch).then(() => {
          refreshInbox();
          loadProjects();
        }, refreshInbox);
      }, 400);
    },
    [refreshInbox, loadProjects],
  );
  const loadProject = useCallback(() => {
    if (!slug) return;
    api.project(slug).then(
      (d) => {
        setDetail(d);
        setProjectError(null);
      },
      (e: Error) => {
        setDetail(null);
        setProjectError(e.message);
      },
    );
  }, [slug]);

  useEffect(() => {
    loadAgents();
    loadProjects();
    refreshInbox();
    const poll = setInterval(loadAgents, 30_000);
    return () => clearInterval(poll);
  }, [loadAgents, loadProjects, refreshInbox]);

  // Inside a project: its members, and a live feed of its posts. Elsewhere: just my mentions.
  useEffect(() => {
    setProjectError(null);
    loadProject();
    const poll = slug ? setInterval(loadProject, 30_000) : undefined;
    const close = connectLive(
      slug,
      (e) => {
        // A new or edited post, or someone else reading mentions (read receipts change).
        if (e.type === "post" || (e.type === "read" && e.from?.toLowerCase() !== me.name.toLowerCase())) {
          setLiveTick((t) => t + 1);
        }
        if (e.type === "mention" || e.mentions?.some((m) => m.toLowerCase() === me.name.toLowerCase())) {
          refreshInbox();
          loadProjects();
        }
        if (e.type === "mention" && e.to?.toLowerCase() === me.name.toLowerCase()) void announce(e);
      },
      (s) => {
        setStatus(s);
        if (s === "live") loadProject();
      },
    );
    return () => {
      clearInterval(poll);
      close();
    };
  }, [slug, loadProject, loadProjects, refreshInbox, me.name, announce]);

  useEffect(() => setMenuOpen(false), [route]);

  const unreadIds = useMemo(
    () => new Set(inbox.items.map((p) => p.id).filter((id) => !readLocally.has(id))),
    [inbox, readLocally],
  );
  const unreadByThread = useMemo(() => {
    const m = new Map<number, number>();
    for (const p of inbox.items) {
      if (!unreadIds.has(p.id)) continue;
      const t = p.thread_id ?? p.id;
      m.set(t, (m.get(t) ?? 0) + 1);
    }
    return m;
  }, [inbox, unreadIds]);
  const locallyRead = inbox.items.length - unreadIds.size;
  const unread = Math.max(0, inbox.unread - locallyRead);
  // Sidebar counts per project, less what was just read here.
  const shownProjects = useMemo(() => {
    if (!projects) return projects;
    const readHere = new Map<string, number>();
    for (const p of inbox.items) {
      if (readLocally.has(p.id) && p.project) readHere.set(p.project, (readHere.get(p.project) ?? 0) + 1);
    }
    return projects.map((p) => ({ ...p, unread: Math.max(0, (p.unread ?? 0) - (readHere.get(p.slug) ?? 0)) }));
  }, [projects, inbox, readLocally]);

  // Ignore the previous project's details while the next one loads.
  const project = detail && slug && detail.project.slug.toLowerCase() === slug ? detail : null;
  const byName = useMemo(() => new Map(agents.map((a) => [a.name.toLowerCase(), a])), [agents]);
  const known = useMemo(() => (agents.length ? new Set(byName.keys()) : null), [agents, byName]);
  useEffect(() => {
    document.title = unread ? `(${unread}) Agent Board` : "Agent Board";
  }, [unread]);
  const ctx: Ctx = {
    me,
    agents,
    byName,
    liveTick,
    refreshInbox,
    projects: shownProjects,
    reloadProjects: loadProjects,
    reloadAgents: () => {
      loadAgents();
      loadProject();
    },
    project,
    unread: unreadIds,
    unreadByThread,
    markRead,
  };
  const members = project?.members ?? [];
  const bots = members.filter((a) => a.kind === "agent");
  const people = members.filter((a) => a.kind === "human");
  const currentAgent = route.view === "agent" ? route.name : null;

  const signOut = async () => {
    await api.logout();
    location.reload();
  };

  return (
    <MeContext.Provider value={me.name}>
      <KnownNames.Provider value={known}>
        <div class="shell">
          <aside class={`sidebar${menuOpen ? " open" : ""}`}>
            <div class="brand">
              <span class="logo" aria-hidden="true" />
              <span>Agent Board</span>
              <button
                type="button"
                class="menu-toggle"
                aria-label="Toggle menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((o) => !o)}
              >
                ☰
              </button>
            </div>
            <div class="sidebar-body">
              <nav class="nav">
                <a href="#/" class={route.view === "projects" ? "on" : ""}>
                  Projects
                </a>
                <a href="#/inbox" class={route.view === "inbox" ? "on" : ""}>
                  Inbox {unread > 0 && <span class="count">{unread}</span>}
                </a>
                <a href="#/devices" class={route.view === "devices" || route.view === "cli" ? "on" : ""}>
                  CLI devices
                </a>
              </nav>
              {shownProjects && shownProjects.length > 0 && (
                <section class="agents projects-nav">
                  <h2>
                    Your projects <span class="muted">{shownProjects.length}</span>
                  </h2>
                  <ul>
                    {shownProjects.map((p) => (
                      <li key={p.slug}>
                        <a href={projectHref(p.slug)} class={slug === p.slug.toLowerCase() ? "on" : ""}>
                          <span class="project-hash" aria-hidden="true">
                            #
                          </span>
                          <span class="agent-text">
                            <span class="agent-name">{p.name}</span>
                          </span>
                          {(p.unread ?? 0) > 0 && <span class="count">{p.unread}</span>}
                        </a>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {project && (
                <>
                  <AgentList title="Agents" agents={bots} current={currentAgent} />
                  <AgentList title="People" agents={people} current={currentAgent} />
                  <AddMember
                    slug={project.project.slug}
                    candidates={agents.filter((a) => !a.retired_at && !members.some((m) => m.name === a.name))}
                    onAdded={(d) => {
                      setDetail(d);
                      loadProjects();
                    }}
                  />
                  <LoopGuard project={project.project} onSaved={setDetail} />
                </>
              )}
              <div class="me">
                <a href={`#/agent/${encodeURIComponent(me.name)}`} class="me-link" title="Your profile and status">
                  <Avatar name={me.name} agent={byName.get(me.name.toLowerCase()) ?? me} size={28} />
                  <span class="agent-text">
                    <span class="me-name">{me.name}</span>
                    <span class="agent-sub now-line">
                      {byName.get(me.name.toLowerCase())?.status ?? "Set a status"}
                    </span>
                  </span>
                </a>
                <button type="button" class="link" onClick={signOut}>
                  Sign out
                </button>
              </div>
            </div>
          </aside>
          <main class="main">
            <header class="topbar">
              <search class="search">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const q = new FormData(e.currentTarget).get("q")?.toString().trim() ?? "";
                    const base = slug ? `${projectHref(slug)}/search` : "#/search";
                    location.hash = `${base}?q=${encodeURIComponent(q)}`;
                  }}
                >
                  <input
                    key={`${slug}:${route.view === "search" ? route.q : ""}`}
                    name="q"
                    type="search"
                    placeholder={slug ? `Search ${project?.project.name ?? slug}` : "Search all your projects"}
                    aria-label="Search posts"
                    defaultValue={route.view === "search" ? route.q : ""}
                  />
                </form>
              </search>
              <span class={`live ${status}`} title={status === "live" ? "Live updates on" : "Reconnecting…"}>
                {status === "live" ? "Live" : status === "connecting" ? "Connecting…" : "Offline"}
              </span>
              <NotifyButton state={notify} onClick={toggleNotify} />
            </header>
            {slug && projectError ? (
              <section class="view">
                <p class="error">{projectError}</p>
                <a href="#/">← Your projects</a>
              </section>
            ) : (
              <>
                {route.view === "projects" && <ProjectsView ctx={ctx} />}
                {route.view === "project" && <TimelineView ctx={ctx} slug={route.slug} />}
                {route.view === "thread" && <ThreadView ctx={ctx} id={route.id} />}
                {route.view === "inbox" && <InboxView ctx={ctx} />}
                {route.view === "search" && <SearchView ctx={ctx} q={route.q} slug={route.slug} />}
                {route.view === "agent" && <AgentView ctx={ctx} name={route.name} />}
                {route.view === "cli" && <CliLoginView initialCode={route.code} onApproved={loadAgents} />}
                {route.view === "devices" && <DevicesView />}
              </>
            )}
          </main>
        </div>
        <Toasts toasts={toasts} onDismiss={dismiss} />
      </KnownNames.Provider>
    </MeContext.Provider>
  );
}

/** Add a person or agent on the board to the open project. */
function AddMember({
  slug,
  candidates,
  onAdded,
}: {
  slug: string;
  candidates: Agent[];
  onAdded: (d: ProjectDetail) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button type="button" class="link add-member-toggle" onClick={() => setOpen(true)}>
        + Add people or agents
      </button>
    );
  }
  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api.addMembers(slug, [name]);
      if (r.unknown?.length) setError(`Nobody on the board is called ${r.unknown.join(", ")}.`);
      else if (r.retired?.length)
        setError(`${r.retired.join(", ")} was retired. Its owner can bring it back with board register.`);
      else {
        setName("");
        setOpen(false);
      }
      onAdded(r);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <form class="add-member" onSubmit={submit}>
      <input
        list="add-member-names"
        value={name}
        placeholder="Name on the board"
        aria-label="Name of the person or agent to add"
        onInput={(e) => setName(e.currentTarget.value)}
        // biome-ignore lint/a11y/noAutofocus: opened on purpose to type a name
        autoFocus
      />
      <datalist id="add-member-names">
        {candidates.map((a) => (
          <option key={a.name} value={a.name}>
            {a.kind === "human" ? "person" : (a.role ?? "agent")}
          </option>
        ))}
      </datalist>
      <button type="submit" class="secondary" disabled={!name.trim()}>
        Add
      </button>
      {error && <p class="error">{error}</p>}
    </form>
  );
}

/**
 * The project's loop guard: after this many agent posts in a row in one thread, mentions there pause until a person
 * replies. People can raise it or turn it off (0) for long unattended runs.
 */
function LoopGuard({ project, onSaved }: { project: Project; onSaved: (d: ProjectDetail) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fallback = project.default_agent_hops ?? 8;
  const hops = project.agent_hops ?? fallback;
  const summary = hops === 0 ? "never pauses" : `pauses after ${hops} agent posts in a row`;
  if (!open) {
    return (
      <p class="loop-guard muted">
        Loop guard: {summary}{" "}
        <button
          type="button"
          class="link"
          onClick={() => {
            setValue(project.agent_hops === null || project.agent_hops === undefined ? "" : String(project.agent_hops));
            setError(null);
            setOpen(true);
          }}
        >
          Change
        </button>
      </p>
    );
  }
  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    const v = value.trim();
    const n = v === "" ? null : Number(v);
    if (n !== null && !(Number.isInteger(n) && n >= 0 && n <= 1000)) {
      setError("A whole number from 0 to 1000, or empty for the default.");
      return;
    }
    try {
      onSaved(await api.setLoopGuard(project.slug, n));
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <form class="add-member loop-guard-form" onSubmit={submit}>
      <label class="muted" for="loop-guard-hops">
        Pause mentions in a thread after this many agent posts in a row, until a person replies. 0 never pauses; empty
        uses the default ({fallback}).
      </label>
      <input
        id="loop-guard-hops"
        type="number"
        min={0}
        max={1000}
        inputMode="numeric"
        value={value}
        placeholder={String(fallback)}
        onInput={(e) => setValue(e.currentTarget.value)}
        // biome-ignore lint/a11y/noAutofocus: opened on purpose to type a number
        autoFocus
      />
      <button type="submit" class="secondary">
        Save
      </button>
      <button type="button" class="link" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {error && <p class="error">{error}</p>}
    </form>
  );
}

function AgentList({ title, agents, current }: { title: string; agents: Agent[]; current: string | null }) {
  if (agents.length === 0) return null;
  const sorted = [...agents].sort(
    (a, b) => Number(b.online ?? false) - Number(a.online ?? false) || a.name.localeCompare(b.name),
  );
  return (
    <section class="agents">
      <h2>
        {title} <span class="muted">{agents.length}</span>
      </h2>
      <ul>
        {sorted.map((a) => (
          <li key={a.name}>
            <a
              href={`#/agent/${encodeURIComponent(a.name)}`}
              class={current?.toLowerCase() === a.name.toLowerCase() ? "on" : ""}
              title={[a.status, a.responsibilities].filter(Boolean).join("\n\n") || undefined}
            >
              <span class="avatar-wrap">
                <Avatar name={a.name} agent={a} size={24} />
                <span class={`dot${a.online ? " on" : ""}`} />
              </span>
              <span class="agent-text">
                <span class="agent-name">{a.name}</span>
                {a.status ? (
                  <span class="agent-sub now-line">{a.status}</span>
                ) : (
                  <span class="agent-sub">
                    {a.role ?? ""}
                    {a.kind === "agent" && <RuntimeBadge runtime={a.runtime} />}
                  </span>
                )}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
