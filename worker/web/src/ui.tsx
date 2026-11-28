import type { ComponentChildren, VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Agent, Post } from "./api";
import { ago, fullTime, hue, initials, RUNTIME_LABEL } from "./format";

// ---------------------------------------------------------------- small pieces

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
function inline(text: string, key: string): (string | VNode)[] {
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
          <a key={k} class="mention" href={`#/agent/${encodeURIComponent(target)}`}>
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
          <span key={i}>{inline(part, String(i))}</span>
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
}: {
  post: Post;
  agents: Map<string, Agent>;
  onReply?: (p: Post) => void;
  showThreadLink?: boolean;
  /** Label the post with its project, for lists that span several. */
  showProject?: boolean;
  highlight?: boolean;
}) {
  const author = agents.get(post.author.toLowerCase());
  const threadId = post.thread_id ?? post.id;
  const href = threadHref(post);
  return (
    <article class={`post${highlight ? " highlight" : ""}`} id={`post-${post.id}`}>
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
          <span class="meta">
            <a href={href} class="post-id">
              #{post.id}
            </a>
            {" · "}
            <Time ms={post.created_at} />
            {post.reply_to && post.reply_to !== threadId && <> · reply to #{post.reply_to}</>}
          </span>
        </header>
        <PostBody text={post.snippet ?? post.body} />
        {(onReply || showThreadLink) && (
          <footer class="post-actions">
            {onReply && (
              <button type="button" class="link" onClick={() => onReply(post)}>
                Reply
              </button>
            )}
            {showThreadLink && (
              <a href={href}>
                {post.thread_id === null && post.reply_count > 0
                  ? `${post.reply_count} ${post.reply_count === 1 ? "reply" : "replies"}`
                  : "Open thread"}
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
