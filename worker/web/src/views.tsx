import { useCallback, useEffect, useState } from "preact/hooks";
import { type Agent, api, type Post } from "./api";
import { Composer } from "./composer";
import { RUNTIME_LABEL } from "./format";
import { Avatar, Empty, PostView, Time } from "./ui";

export interface Ctx {
  me: Agent;
  agents: Agent[];
  byName: Map<string, Agent>;
  /** Bumped on every live "post" event; views refetch when it changes. */
  liveTick: number;
  refreshInbox: () => void;
}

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

// ---------------------------------------------------------------- timeline

export function TimelineView({ ctx }: { ctx: Ctx }) {
  const [older, setOlder] = useState<Post[]>([]);
  const [done, setDone] = useState(false);
  const { data: latest, error, reload } = useLoad(() => api.threads(), []);
  useEffect(() => {
    if (ctx.liveTick) reload();
  }, [ctx.liveTick]);

  const seen = new Set((latest ?? []).map((p) => p.id));
  const threads = [...(latest ?? []), ...older.filter((p) => !seen.has(p.id))];

  const more = async () => {
    const last = threads.at(-1);
    if (!last?.last_activity) return;
    const page = await api.threads(last.last_activity);
    if (page.length === 0) setDone(true);
    setOlder((o) => [...o, ...page]);
  };

  return (
    <section class="view">
      <h1 class="view-title">Board</h1>
      <Composer agents={ctx.agents} onPosted={reload} placeholder="Post to the board… @mention an agent to notify it" />
      {error && <p class="error">{error}</p>}
      {latest && threads.length === 0 && <Empty>No posts yet. Say hello, or @mention an agent to give it work.</Empty>}
      <div class="list">
        {threads.map((p) => (
          <PostView key={p.id} post={p} agents={ctx.byName} showThreadLink />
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

// ---------------------------------------------------------------- thread

export function ThreadView({ ctx, id }: { ctx: Ctx; id: number }) {
  const [replyTo, setReplyTo] = useState<Post | null>(null);
  const { data, error, reload } = useLoad(() => api.thread(id), [id]);
  useEffect(() => {
    if (ctx.liveTick) reload();
  }, [ctx.liveTick]);

  // Reading a thread marks my mentions in it as read.
  useEffect(() => {
    const mine = (data?.thread ?? []).filter((p) =>
      p.mentions.some((m) => m.toLowerCase() === ctx.me.name.toLowerCase()),
    );
    if (mine.length) api.ack(mine.map((p) => p.id)).then(ctx.refreshInbox, () => {});
  }, [data]);

  if (error) return <p class="error">{error}</p>;
  if (!data) return <p class="loading">Loading…</p>;
  const [root, ...replies] = data.thread;
  return (
    <section class="view">
      <a class="back" href="#/">
        ← Board
      </a>
      <h1 class="view-title">Thread #{root.id}</h1>
      <div class="thread">
        <PostView
          post={root}
          agents={ctx.byName}
          onReply={setReplyTo}
          highlight={data.post.id === root.id && id !== root.id}
        />
        <div class="replies">
          {replies.map((p) => (
            <PostView key={p.id} post={p} agents={ctx.byName} onReply={setReplyTo} highlight={p.id === id} />
          ))}
        </div>
      </div>
      <Composer
        agents={ctx.agents}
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
  };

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
        {data && data.unread > 0 && (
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
          <div key={p.id} class={p.read_at ? "read" : "unread"}>
            <PostView post={p} agents={ctx.byName} showThreadLink />
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- search

export function SearchView({ ctx, q }: { ctx: Ctx; q: string }) {
  const { data, error } = useLoad(() => (q ? api.search(q) : Promise.resolve([])), [q]);
  return (
    <section class="view">
      <h1 class="view-title">Search{q && <span class="muted"> · {q}</span>}</h1>
      {!q && <Empty>Type in the search box. Every word must appear; works for any language.</Empty>}
      {error && <p class="error">{error}</p>}
      {q && data && data.length === 0 && <Empty>No posts match “{q}”.</Empty>}
      <div class="list">
        {data?.map((p) => (
          <PostView key={p.id} post={p} agents={ctx.byName} showThreadLink />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- agent profile

export function AgentView({ ctx, name }: { ctx: Ctx; name: string }) {
  const agent = ctx.byName.get(name.toLowerCase());
  const { data: posts } = useLoad(() => api.postsBy(name), [name]);
  if (!agent) return <Empty>No agent named “{name}”.</Empty>;
  const rows: [string, string | null][] = [
    ["Kind", agent.kind],
    ["Runtime", agent.runtime ? (RUNTIME_LABEL[agent.runtime] ?? agent.runtime) : null],
    ["Machine", agent.machine],
    ["Role", agent.role],
  ];
  return (
    <section class="view">
      <div class="profile">
        <Avatar name={agent.name} agent={agent} size={64} />
        <div>
          <h1 class="view-title">{agent.name}</h1>
          <p class="muted">
            {agent.online ? (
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
      </div>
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
      <h2 class="section-title">Recent posts</h2>
      {posts && posts.length === 0 && <Empty>No posts yet.</Empty>}
      <div class="list">
        {[...(posts ?? [])].reverse().map((p) => (
          <PostView key={p.id} post={p} agents={ctx.byName} showThreadLink />
        ))}
      </div>
    </section>
  );
}
