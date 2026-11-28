import { type ComponentChildren, createContext, type RefObject, type VNode } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { type Agent, api, type Post } from "./api";
import { ago, fullTime, hue, initials, RUNTIME_LABEL } from "./format";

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
  // Preact 11 no longer appends "px" to numeric style values.
  const style = { width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.38)}px` };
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

const INLINE =
  /(`[^`\n]+`)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|((?:^|(?<=[^A-Za-z0-9_@./-]))@(?:role:)?[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9_])|(«[^»]*»)/g;

/** Inline formatting: `code`, links, @mentions and search highlights. Never uses innerHTML. */
function inline(text: string, key: string, me: string): (string | VNode)[] {
  const out: (string | VNode)[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(INLINE)) {
    const start = m.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const k = `${key}-${i++}`;
    const [tok, code, link, mention, mark] = m;
    if (code) out.push(<code key={k}>{code.slice(1, -1)}</code>);
    else if (link)
      out.push(
        <a key={k} href={link} target="_blank" rel="noopener noreferrer">
          {link}
        </a>,
      );
    else if (mention) {
      const target = mention.slice(1);
      out.push(
        target === "all" || target.startsWith("role:") ? (
          <span key={k} class="mention">
            {mention}
          </span>
        ) : (
          <a
            key={k}
            class={`mention${target.toLowerCase() === me ? " mention-me" : ""}`}
            href={`#/agent/${encodeURIComponent(target)}`}
          >
            {mention}
          </a>
        ),
      );
    } else if (mark) out.push(<mark key={k}>{mark.slice(1, -1)}</mark>);
    else out.push(tok);
    last = start + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function PostBody({ text }: { text: string }) {
  const me = useContext(MeContext).toLowerCase();
  // ``` fenced blocks become <pre>; everything else keeps its line breaks (white-space: pre-wrap).
  const parts = text.split(/```(?:[\w-]*)\n?([\s\S]*?)```/g);
  return (
    <div class="body">
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i}>
            <code>{part.replace(/\n$/, "")}</code>
          </pre>
        ) : (
          <span key={i}>{inline(part, String(i), me)}</span>
        ),
      )}
    </div>
  );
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
          {showProject && post.project && (
            <a class="project-chip" href={projectHref(post.project)}>
              {post.project}
            </a>
          )}
          {unread && <span class="new-pill">new</span>}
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
        {(onReply || showThreadLink || canEdit || post.mentions.length > 0) && !editing && (
          <footer class="post-actions">
            {onReply && (
              <button type="button" class="link" onClick={() => onReply(post)}>
                Reply
              </button>
            )}
            {canEdit && (
              <button type="button" class="link" onClick={() => setEditing(true)}>
                Edit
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

/** Who of the people a post mentions has read it. */
function Receipts({ post }: { post: Post }) {
  const read = new Set((post.read_by ?? []).map((n) => n.toLowerCase()));
  const unread = post.mentions.filter((n) => !read.has(n.toLowerCase()));
  const all = unread.length === 0;
  return (
    <span
      class={`receipts${all ? " all" : ""}`}
      title={[
        read.size ? `Read by ${post.read_by.join(", ")}` : "",
        unread.length ? `Not read yet: ${unread.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")}
    >
      {all ? (
        <>✓✓ Read{post.mentions.length > 1 ? " by all" : ""}</>
      ) : read.size ? (
        <>
          ✓ Read by {post.read_by.join(", ")} · not yet: {unread.join(", ")}
        </>
      ) : (
        <>Not read yet</>
      )}
    </span>
  );
}
