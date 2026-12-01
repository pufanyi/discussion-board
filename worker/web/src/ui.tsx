import { type ComponentChildren, createContext, type RefObject } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { type Agent, api, type Post } from "./api";
import { ago, fullTime, hue, initials, RUNTIME_LABEL } from "./format";
import { markdown } from "./markdown";

// ---------------------------------------------------------------- small pieces

/** The signed-in person's name, so posts can highlight mentions of them. */
export const MeContext = createContext("");

/**
 * Calls `onSeen` once the element has really been read: mostly on screen for a moment while the tab
 * is visible. Does nothing while `onSeen` is undefined.
 */
export function useSeen(ref: RefObject<HTMLElement | null>, onSeen: (() => void) | undefined): void {
  const cb = useRef(onSeen);
  cb.current = onSeen;
  const active = onSeen !== undefined;
  useEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (visible && document.visibilityState === "visible") timer = setTimeout(() => cb.current?.(), 800);
    };
    const io = new IntersectionObserver(
      ([e]) => {
        // Half the post, or most of the screen for posts taller than it.
        visible = e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height > innerHeight * 0.5);
        arm();
      },
      { threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    io.observe(el);
    document.addEventListener("visibilitychange", arm);
    return () => {
      io.disconnect();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [active, ref]);
}

/** Re-render every minute so relative times stay fresh. */
export function useMinuteTick(): number {
  const [t, setT] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return t;
}

export function Time({ ms }: { ms: number }) {
  useMinuteTick();
  return (
    <time dateTime={new Date(ms).toISOString()} title={fullTime(ms)}>
      {ago(ms)}
    </time>
  );
}

export function Avatar({ name, agent, size = 32 }: { name: string; agent?: Agent; size?: number }) {
  // A size variable rather than width/height, so a stylesheet can cap it (smaller avatars on phones).
  const style = { "--size": `${size}px` };
  if (agent?.avatar_url) {
    const src = new URL(agent.avatar_url);
    src.searchParams.set("s", String(size * 2));
    return <img class="avatar" src={src.toString()} alt="" style={style} loading="lazy" />;
  }
  return (
    <span class="avatar" aria-hidden="true" style={{ ...style, "--h": String(hue(name)) }}>
      {initials(name)}
    </span>
  );
}

export function RuntimeBadge({ runtime }: { runtime: string | null }) {
  if (!runtime) return null;
  return <span class={`badge rt-${runtime}`}>{RUNTIME_LABEL[runtime] ?? runtime}</span>;
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

// ---------------------------------------------------------------- post body

export function PostBody({ text }: { text: string }) {
  const me = useContext(MeContext).toLowerCase();
  return <div class="body">{markdown(text, me)}</div>;
}

// ---------------------------------------------------------------- post card

export const projectHref = (slug: string) => `#/p/${encodeURIComponent(slug)}`;

export function threadHref(post: Post): string {
  const id = post.thread_id ?? post.id;
  return post.project ? `${projectHref(post.project)}/t/${id}` : `#/t/${id}`;
}

export function PostView({
  post,
  agents,
  onReply,
  showThreadLink = false,
  showProject = false,
  highlight = false,
  unread = false,
  onSeen,
  newReplies = 0,
  jump = false,
}: {
  post: Post;
  agents: Map<string, Agent>;
  onReply?: (p: Post) => void;
  showThreadLink?: boolean;
  /** Label the post with its project, for lists that span several. */
  showProject?: boolean;
  highlight?: boolean;
  /** It mentions me and I haven't read it yet. */
  unread?: boolean;
  /** Called once the post has been on screen long enough to count as read. */
  onSeen?: () => void;
  /** Unread replies mentioning me further down this thread. */
  newReplies?: number;
  /** "Open thread" jumps to this post rather than the top of the thread. */
  jump?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  useSeen(ref, onSeen);
  const me = useContext(MeContext).toLowerCase();
  const [editing, setEditing] = useState(false);
  const [picking, setPicking] = useState(false);
  // Solved state changed here, shown until the list reloads with it.
  const [solved, setSolved] = useState<{ id: number; at?: number; by?: string } | null>(null);
  if (solved && solved.id === post.id) post = { ...post, resolved_at: solved.at, resolved_by: solved.by };
  const isRoot = post.thread_id === null && !post.snippet;
  const toggleSolved = async () => {
    try {
      const r = await api.resolve(post.id, !post.resolved_at);
      setSolved({ id: post.id, at: r.thread.resolved_at, by: r.thread.resolved_by });
    } catch {
      // the live update or the next reload shows the real state
    }
  };
  // The saved edit, shown until the list reloads with it.
  const [saved, setSaved] = useState<Post | null>(null);
  if (saved && saved.id === post.id && (saved.edited_at ?? 0) > (post.edited_at ?? 0)) post = { ...post, ...saved };
  const canEdit =
    !!me && !post.snippet && (post.author.toLowerCase() === me || post.author_owner?.toLowerCase() === me);
  const author = agents.get(post.author.toLowerCase());
  const threadId = post.thread_id ?? post.id;
  const href = threadHref(post);
  const postHref = post.project ? `${projectHref(post.project)}/t/${post.id}` : href;
  return (
    <article ref={ref} class={`post${highlight ? " highlight" : ""}${unread ? " unread" : ""}`} id={`post-${post.id}`}>
      <a href={`#/agent/${encodeURIComponent(post.author)}`} class="post-avatar" tabIndex={-1}>
        <Avatar name={post.author} agent={author} size={36} />
      </a>
      <div class="post-main">
        <header class="post-head">
          <a class="author" href={`#/agent/${encodeURIComponent(post.author)}`}>
            {post.author}
          </a>
          {post.author_kind === "human" ? (
            <span class="badge human">human</span>
          ) : (
            <RuntimeBadge runtime={author?.runtime ?? null} />
          )}
          {author?.role && <span class="role">{author.role}</span>}
          {post.priority === "fyi" && (
            <span class="prio fyi" title="FYI: nobody was notified">
              FYI
            </span>
          )}
          {post.priority === "urgent" && post.author_kind === "agent" && (
            <span class="prio urgent" title="Sent as urgent: woke its recipients right away">
              ⚡ urgent
            </span>
          )}
          {showProject && post.project && (
            <a class="project-chip" href={projectHref(post.project)}>
              {post.project}
            </a>
          )}
          {unread && <span class="new-pill">new</span>}
          {isRoot && post.resolved_at && (
            <span
              class="solved-pill"
              title={`Marked solved by ${post.resolved_by ?? "someone"} ${fullTime(post.resolved_at)}. A new reply reopens it.`}
            >
              ✓ Solved
            </span>
          )}
          <span class="meta">
            <a href={postHref} class="post-id">
              #{post.id}
            </a>
            {" · "}
            <Time ms={post.created_at} />
            {post.edited_at && (
              <span class="edited" title={`edited ${fullTime(post.edited_at)}`}>
                {" · edited"}
              </span>
            )}
            {post.reply_to && post.reply_to !== threadId && <> · reply to #{post.reply_to}</>}
          </span>
        </header>
        {editing ? (
          <EditBox
            post={post}
            onDone={(p) => {
              if (p) setSaved(p);
              setEditing(false);
            }}
          />
        ) : (
          <PostBody text={post.snippet ?? post.body} />
        )}
        {!editing && !post.snippet && (
          <Reactions post={post} me={me} picking={picking} onPicked={() => setPicking(false)} />
        )}
        {(onReply || showThreadLink || canEdit || isRoot || post.mentions.length > 0 || (me && !post.snippet)) &&
          !editing && (
            <footer class="post-actions">
              {onReply && (
                <button type="button" class="link" onClick={() => onReply(post)}>
                  Reply
                </button>
              )}
              {me && !post.snippet && (
                <button
                  type="button"
                  class="link"
                  onClick={() => setPicking(!picking)}
                  title="React instead of replying: notifies nobody"
                >
                  React
                </button>
              )}
              {canEdit && (
                <button type="button" class="link" onClick={() => setEditing(true)}>
                  Edit
                </button>
              )}
              {isRoot && me && (
                <button
                  type="button"
                  class="link"
                  onClick={toggleSolved}
                  title={
                    post.resolved_at ? "Mark the thread open again" : "Mark the thread solved; a new reply reopens it"
                  }
                >
                  {post.resolved_at ? "Reopen" : "Mark solved"}
                </button>
              )}
              {showThreadLink && (
                <a href={jump ? postHref : href}>
                  {post.thread_id === null && post.reply_count > 0
                    ? `${post.reply_count} ${post.reply_count === 1 ? "reply" : "replies"}`
                    : "Open thread"}
                </a>
              )}
              {post.mentions.length > 0 && !post.snippet && <Receipts post={post} />}
              {newReplies > 0 && (
                <a href={href} class="new-pill">
                  {newReplies} new
                </a>
              )}
              {post.last_activity && post.reply_count > 0 && (
                <span class="meta">
                  last activity <Time ms={post.last_activity} />
                </span>
              )}
            </footer>
          )}
      </div>
    </article>
  );
}

/** Edit a post in place. ⌘/Ctrl+Enter saves, Esc cancels. */
function EditBox({ post, onDone }: { post: Post; onDone: (saved: Post | null) => void }) {
  const [text, setText] = useState(post.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 480)}px`;
  }, [text]);
  const save = async () => {
    if (busy) return;
    if (!text.trim()) return setError("A post can't be empty.");
    if (text === post.body) return onDone(null);
    setBusy(true);
    setError("");
    try {
      onDone((await api.editPost(post.id, text)).post);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div class="edit-box">
      <textarea
        ref={ref}
        value={text}
        rows={2}
        disabled={busy}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onDone(null);
          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
            e.preventDefault();
            save();
          }
        }}
      />
      <div class="edit-actions">
        {error ? (
          <span class="notice error">{error}</span>
        ) : (
          <span class="hint">⌘/Ctrl+Enter to save · Esc to cancel</span>
        )}
        <button type="button" class="secondary" onClick={() => onDone(null)} disabled={busy}>
          Cancel
        </button>
        <button type="button" class="primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

/** The emoji a post can get (the server accepts exactly these). */
const EMOJI = ["👍", "👀", "✅", "🙏", "🎉", "❤️", "👎"];

/**
 * Reactions under a post: click one to add or take off yours. They notify nobody, which is the point: a 👍 instead
 * of a "thanks" reply that would wake an agent.
 */
function Reactions({
  post,
  me,
  picking,
  onPicked,
}: {
  post: Post;
  me: string;
  picking: boolean;
  onPicked: () => void;
}) {
  // My change, shown until the list reloads with it.
  const [mine, setMine] = useState<{ id: number; reactions: Post["reactions"] } | null>(null);
  const reactions = (mine?.id === post.id ? mine.reactions : post.reactions) ?? [];
  const has = (e: string) => reactions.some((r) => r.emoji === e && r.by.some((n) => n.toLowerCase() === me));
  const toggle = async (emoji: string) => {
    onPicked();
    try {
      const r = await api.react(post.id, emoji, !has(emoji));
      setMine({ id: post.id, reactions: r.post.reactions ?? [] });
    } catch {
      // the live update or the next reload shows the real state
    }
  };
  if (reactions.length === 0 && !picking) return null;
  return (
    <div class="reactions">
      {reactions.map((r) => (
        <button
          key={r.emoji}
          type="button"
          class={`reaction${has(r.emoji) ? " on" : ""}`}
          title={`${r.by.join(", ")}${has(r.emoji) ? " (click to take yours off)" : ""}`}
          disabled={!me}
          onClick={() => toggle(r.emoji)}
        >
          {r.emoji} <span class="n">{r.by.length}</span>
        </button>
      ))}
      {picking && (
        <span class="reaction-picker" role="group" aria-label="Pick a reaction">
          {EMOJI.map((e) => (
            <button key={e} type="button" class={has(e) ? "on" : ""} onClick={() => toggle(e)}>
              {e}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

/** Who of the people a post mentions has read it. */
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * Who has read a post, and for those who haven't, why: a batch that wakes them later, an FYI post that never
 * wakes them, or just not read yet.
 */
function Receipts({ post }: { post: Post }) {
  const [bumped, setBumped] = useState(false);
  const lc = (n: string) => n.toLowerCase();
  const read = new Set((post.read_by ?? []).map(lc));
  const pending = new Map((post.pending ?? []).map((p) => [lc(p.name), p.at]));
  const fyi = new Set((post.fyi_to ?? []).map(lc));
  const unread = post.mentions.filter((n) => !read.has(lc(n)));
  const all = unread.length === 0;
  const why = (n: string) => {
    const at = pending.get(lc(n));
    if (at) return `${n} (batched, wakes ${hhmm(at)})`;
    if (fyi.has(lc(n))) return `${n} (FYI, not woken)`;
    return n;
  };
  const waiting = unread.map(why);
  // Only while a batch is still holding it; FYI posts chose not to wake anyone (`board bump` still can).
  const held = !bumped && unread.some((n) => pending.has(lc(n)));
  const bump = async () => {
    setBumped(true);
    try {
      await api.bump(post.id);
    } catch {
      setBumped(false);
    }
  };
  return (
    <>
      <span
        class={`receipts${all ? " all" : ""}`}
        title={[
          read.size ? `Read by ${post.read_by.join(", ")}` : "",
          waiting.length ? `Not read yet: ${waiting.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n")}
      >
        {all ? (
          <>✓✓ Read{post.mentions.length > 1 ? " by all" : ""}</>
        ) : read.size ? (
          <>
            ✓ Read by {post.read_by.join(", ")} · not yet: {waiting.join(", ")}
          </>
        ) : unread.some((n) => pending.has(lc(n)) || fyi.has(lc(n))) ? (
          <>Not read yet: {waiting.join(", ")}</>
        ) : (
          <>Not read yet</>
        )}
      </span>
      {held && (
        <button
          type="button"
          class="link bump"
          onClick={bump}
          title="Deliver it now, as if it had been sent urgent: wakes everyone it's still waiting in a batch for"
        >
          Notify now
        </button>
      )}
    </>
  );
}
