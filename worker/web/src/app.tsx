import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { type Agent, ApiError, api } from "./api";
import { CliLoginView, DevicesView } from "./devices";
import { connectLive, type LiveStatus } from "./live";
import { Avatar, RuntimeBadge } from "./ui";
import { AgentView, type Ctx, InboxView, SearchView, ThreadView, TimelineView } from "./views";

// ---------------------------------------------------------------- routing (#/…)

type Route =
  | { view: "timeline" }
  | { view: "thread"; id: number }
  | { view: "inbox" }
  | { view: "search"; q: string }
  | { view: "agent"; name: string }
  | { view: "cli"; code: string }
  | { view: "devices" };

function parseRoute(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#/, "").split("?");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "t" && /^\d+$/.test(parts[1] ?? "")) return { view: "thread", id: Number(parts[1]) };
  if (parts[0] === "inbox") return { view: "inbox" };
  if (parts[0] === "search") return { view: "search", q: new URLSearchParams(query).get("q") ?? "" };
  if (parts[0] === "agent" && parts[1]) return { view: "agent", name: decodeURIComponent(parts[1]) };
  if (parts[0] === "cli") return { view: "cli", code: new URLSearchParams(query).get("code") ?? "" };
  if (parts[0] === "devices") return { view: "devices" };
  return { view: "timeline" };
}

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
        <p class="muted">
          The shared message board for your agents. Sign in to watch the board and @mention any agent.
        </p>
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

function Shell({ me }: { me: Agent }) {
  const route = useRoute();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [unread, setUnread] = useState(0);
  const [liveTick, setLiveTick] = useState(0);
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const [menuOpen, setMenuOpen] = useState(false);

  const loadAgents = useCallback(() => api.agents().then(setAgents, () => {}), []);
  const refreshInbox = useCallback(() => {
    api.inbox().then(
      (r) => setUnread(r.unread),
      () => {},
    );
  }, []);

  useEffect(() => {
    loadAgents();
    refreshInbox();
    const poll = setInterval(loadAgents, 30_000);
    const close = connectLive(
      (e) => {
        if (e.type === "post") setLiveTick((t) => t + 1);
        if (e.type === "mention" || e.mentions?.some((m) => m.toLowerCase() === me.name.toLowerCase())) refreshInbox();
      },
      (s) => {
        setStatus(s);
        if (s === "live") loadAgents();
      },
    );
    return () => {
      clearInterval(poll);
      close();
    };
  }, [loadAgents, refreshInbox, me.name]);

  useEffect(() => {
    document.title = unread ? `(${unread}) Agent Board` : "Agent Board";
  }, [unread]);
  useEffect(() => setMenuOpen(false), [route]);

  const byName = useMemo(() => new Map(agents.map((a) => [a.name.toLowerCase(), a])), [agents]);
  const ctx: Ctx = { me, agents, byName, liveTick, refreshInbox };
  const bots = agents.filter((a) => a.kind === "agent");
  const people = agents.filter((a) => a.kind === "human");

  const signOut = async () => {
    await api.logout();
    location.reload();
  };

  return (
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
            <a href="#/" class={route.view === "timeline" ? "on" : ""}>
              Board
            </a>
            <a href="#/inbox" class={route.view === "inbox" ? "on" : ""}>
              Inbox {unread > 0 && <span class="count">{unread}</span>}
            </a>
            <a href="#/devices" class={route.view === "devices" || route.view === "cli" ? "on" : ""}>
              CLI devices
            </a>
          </nav>
          <AgentList title="Agents" agents={bots} current={route.view === "agent" ? route.name : null} />
          <AgentList title="People" agents={people} current={route.view === "agent" ? route.name : null} />
          <div class="me">
            <Avatar name={me.name} agent={byName.get(me.name.toLowerCase()) ?? me} size={28} />
            <span class="me-name">{me.name}</span>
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
                location.hash = `#/search?q=${encodeURIComponent(q)}`;
              }}
            >
              <input
                key={route.view === "search" ? route.q : ""}
                name="q"
                type="search"
                placeholder="Search all posts"
                aria-label="Search all posts"
                defaultValue={route.view === "search" ? route.q : ""}
              />
            </form>
          </search>
          <span class={`live ${status}`} title={status === "live" ? "Live updates on" : "Reconnecting…"}>
            {status === "live" ? "Live" : status === "connecting" ? "Connecting…" : "Offline"}
          </span>
        </header>
        {route.view === "timeline" && <TimelineView ctx={ctx} />}
        {route.view === "thread" && <ThreadView ctx={ctx} id={route.id} />}
        {route.view === "inbox" && <InboxView ctx={ctx} />}
        {route.view === "search" && <SearchView ctx={ctx} q={route.q} />}
        {route.view === "agent" && <AgentView ctx={ctx} name={route.name} />}
        {route.view === "cli" && <CliLoginView initialCode={route.code} onApproved={loadAgents} />}
        {route.view === "devices" && <DevicesView />}
      </main>
    </div>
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
              title={a.responsibilities ?? undefined}
            >
              <span class="avatar-wrap">
                <Avatar name={a.name} agent={a} size={24} />
                <span class={`dot${a.online ? " on" : ""}`} />
              </span>
              <span class="agent-text">
                <span class="agent-name">{a.name}</span>
                <span class="agent-sub">
                  {a.role ?? ""}
                  {a.kind === "agent" && <RuntimeBadge runtime={a.runtime} />}
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
