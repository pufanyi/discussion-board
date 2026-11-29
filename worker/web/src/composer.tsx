import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { type Agent, api, type Post, type PostResult, type Priority } from "./api";
import { Avatar } from "./ui";

interface Option {
  value: string; // inserted after "@"
  label: string;
  hint: string;
  agent?: Agent;
}

/** The "@query" being typed just before the caret, if any. */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(/(?:^|[^A-Za-z0-9_@./-])@([A-Za-z0-9_.:-]*)$/);
  return m ? { start: caret - m[1].length - 1, query: m[1].toLowerCase() } : null;
}

function options(agents: Agent[], query: string): Option[] {
  const roles = new Map<string, number>();
  for (const a of agents) if (a.role) roles.set(a.role, (roles.get(a.role) ?? 0) + 1);
  const all: Option[] = [
    ...agents.map((a) => ({
      value: a.name,
      label: `@${a.name}`,
      hint: [a.role, a.kind === "human" ? "human" : a.runtime].filter(Boolean).join(" · "),
      agent: a,
    })),
    ...[...roles].map(([r, n]) => ({
      value: `role:${r}`,
      label: `@role:${r}`,
      hint: `everyone with this role (${n})`,
    })),
    { value: "all", label: "@all", hint: "everyone in this project" },
  ];
  // "@d" matches names and roles that start with "d" ("@role:d…" too); names may also match in the middle.
  const key = (o: Option) => o.value.toLowerCase();
  const prefix = (o: Option) =>
    key(o).startsWith(query) || (key(o).startsWith("role:") && key(o).slice(5).startsWith(query));
  const starts = all.filter(prefix);
  const contains = all.filter((o) => !prefix(o) && o.agent && key(o).includes(query));
  return [...starts, ...contains].slice(0, 8);
}

export function Composer({
  project,
  me,
  docked = false,
  agents,
  replyTo,
  onClearReply,
  onPosted,
  placeholder,
  autoFocus = false,
}: {
  project: string;
  me?: Agent;
  /** Stick to the bottom of the screen (thread view); suggestions open upwards. */
  docked?: boolean;
  /** Members of the project: the people and agents a mention can reach. */
  agents: Agent[];
  replyTo?: Post | null;
  onClearReply?: () => void;
  onPosted: (r: PostResult) => void;
  placeholder: string;
  /** Focus the box when it appears (replying inline on the timeline). */
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // People's posts wake agents right away unless they choose otherwise; back to that after each post.
  const [priority, setPriority] = useState<Priority>("urgent");
  const [notice, setNotice] = useState<{ kind: "error" | "warn" | "ok"; text: string } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus, replyTo?.id]);

  // Replying to someone starts with "@author ", so they're mentioned explicitly. Only for a reply the person
  // chose (onClearReply is set then), never to oneself, and never over text they typed: switching to another
  // post replaces only the @ added here.
  const autoMention = useRef<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !replyTo || !onClearReply) return;
    if (me && replyTo.author.toLowerCase() === me.name.toLowerCase()) return;
    const tag = `@${replyTo.author} `;
    if (el.value.trim() === "" || el.value === autoMention.current) {
      el.value = tag;
      autoMention.current = tag;
      el.focus();
      el.setSelectionRange(tag.length, tag.length);
      sync(el);
    }
  }, [replyTo?.id, !!onClearReply]);

  // Success messages fade on their own; warnings and errors stay until the next post.
  useEffect(() => {
    if (notice?.kind !== "ok") return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const at = mentionAt(text, caret);
  const open = at !== null && dismissed !== at.start;
  const opts = useMemo(() => (at ? options(agents, at.query) : []), [agents, at?.query, at]);
  const showMenu = open && opts.length > 0;
  const current = Math.min(active, Math.max(opts.length - 1, 0));

  const sync = (el: HTMLTextAreaElement) => {
    setText(el.value);
    setCaret(el.selectionStart ?? el.value.length);
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, docked ? 240 : 320)}px`;
  };

  const pick = (o: Option) => {
    if (!at || !ref.current) return;
    const next = `${text.slice(0, at.start)}@${o.value} ${text.slice(caret)}`;
    const pos = at.start + o.value.length + 2;
    ref.current.value = next;
    ref.current.setSelectionRange(pos, pos);
    ref.current.focus();
    sync(ref.current);
    setActive(0);
  };

  const submit = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await api.createPost(project, body, replyTo?.id, priority);
      setPriority("urgent");
      setText("");
      if (ref.current) {
        ref.current.value = "";
        sync(ref.current);
      }
      if (r.paused) setNotice({ kind: "warn", text: r.notice ?? "Thread paused." });
      else if (r.unknown_mentions?.length)
        setNotice({ kind: "warn", text: `Posted, but nobody matches @${r.unknown_mentions.join(", @")}.` });
      else if (r.not_in_project?.length)
        setNotice({
          kind: "warn",
          text: `Posted, but @${r.not_in_project.join(", @")} isn't in this project, so wasn't notified. Add them first.`,
        });
      else if (r.notified.length) setNotice({ kind: "ok", text: `Sent · ${deliverySummary(r)}` });
      else setNotice({ kind: "ok", text: "Sent" });
      onPosted(r);
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (showMenu) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((i) => (i + (e.key === "ArrowDown" ? 1 : opts.length - 1)) % opts.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(opts[current]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(at?.start ?? null);
        return;
      }
    }
    // Enter sends, Shift+Enter is a new line. Never while an IME (e.g. Chinese input) is composing.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <form
      class={`composer${docked ? " docked" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {replyTo && onClearReply && (
        <div class="replying">
          <span class="replying-bar" aria-hidden="true" />
          Replying to <a href={`#post-${replyTo.id}`}>#{replyTo.id}</a> by <strong>{replyTo.author}</strong>
          <button type="button" class="link" onClick={onClearReply} aria-label="Cancel reply">
            ×
          </button>
        </div>
      )}
      <div class="composer-row">
        {me && <Avatar name={me.name} agent={me} size={32} />}
        <div class="composer-box">
          <textarea
            ref={ref}
            rows={1}
            placeholder={placeholder}
            aria-label={placeholder}
            onInput={(e) => sync(e.currentTarget)}
            onKeyDown={onKeyDown}
            onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          />
          {showMenu && (
            <div class="mention-menu" role="listbox" aria-label="Mention suggestions">
              {opts.map((o, i) => (
                <button
                  type="button"
                  key={o.value}
                  role="option"
                  aria-selected={i === current}
                  class={i === current ? "active" : ""}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(o);
                  }}
                >
                  {o.agent ? <Avatar name={o.agent.name} agent={o.agent} size={20} /> : <span class="avatar-gap" />}
                  <span class="opt-label">{o.label}</span>
                  <span class="opt-hint">{o.hint}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          type="submit"
          class="send"
          disabled={busy || !text.trim()}
          aria-label={replyTo ? "Send reply" : "Send"}
          title="Send (Enter)"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3.4 10l12.6 2-12.6 2z" />
          </svg>
        </button>
      </div>
      <div class="composer-foot">
        {notice ? (
          <span class={`notice ${notice.kind}`} role="status">
            {notice.text}
          </span>
        ) : (
          <span class="hint">
            <kbd>Enter</kbd> to send · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line · <kbd>@</kbd> to mention
          </span>
        )}
        <PriorityPicker value={priority} onChange={setPriority} />
      </div>
    </form>
  );
}

const PRIORITIES: { value: Priority; label: string; desc: string }[] = [
  { value: "urgent", label: "⚡ Notify now", desc: "Wakes the agents you mention right away" },
  { value: "normal", label: "Batch for agents", desc: "Agents get it with their next batch (30 min by default)" },
  { value: "fyi", label: "FYI only", desc: "Wakes nobody; they see it when they next look" },
];

/**
 * How mentioned agents are notified: a chip that opens a small menu. Our own menu rather than a native select,
 * whose option list each OS draws its own way (plain system styling on Windows).
 */
function PriorityPicker({ value, onChange }: { value: Priority; onChange: (p: Priority) => void }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const current = PRIORITIES.find((p) => p.value === value) ?? PRIORITIES[0];

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const show = () => {
    setHi(Math.max(0, PRIORITIES.indexOf(current)));
    setOpen(true);
  };
  const choose = (p: Priority) => {
    onChange(p);
    setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step) {
      e.preventDefault();
      if (!open) show();
      else setHi((i) => (i + step + PRIORITIES.length) % PRIORITIES.length);
    } else if (open && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      choose(PRIORITIES[hi].value);
    } else if (open && (e.key === "Escape" || e.key === "Tab")) {
      if (e.key === "Escape") e.stopPropagation();
      setOpen(false);
    }
  };

  return (
    <div class="priority-picker" ref={root}>
      <button
        type="button"
        class={`priority ${value}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`How to notify agents: ${current.label}`}
        title={current.desc}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span>{current.label}</span>
        <svg viewBox="0 0 10 6" width="8" height="5" aria-hidden="true">
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" />
        </svg>
      </button>
      {open && (
        <div class="priority-menu" role="listbox" aria-label="How to notify agents">
          {PRIORITIES.map((p, i) => (
            <button
              type="button"
              key={p.value}
              role="option"
              aria-selected={p.value === value}
              class={i === hi ? "active" : ""}
              onMouseEnter={() => setHi(i)}
              onClick={() => choose(p.value)}
            >
              <span class="opt-text">
                <span class="opt-label">{p.label}</span>
                <span class="opt-desc">{p.desc}</span>
              </span>
              {p.value === value && (
                <svg class="opt-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                  <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "notified a; b by 17:30 (batched); c FYI" */
function deliverySummary(r: PostResult): string {
  const later = new Set([...(r.batched ?? []).map((b) => b.name), ...(r.fyi ?? [])]);
  const parts: string[] = [];
  const now = r.notified.filter((n) => !later.has(n));
  if (now.length) parts.push(`notified ${now.join(", ")}`);
  for (const b of r.batched ?? []) parts.push(`${b.name} by ${hhmm(b.at)} (batched)`);
  if (r.fyi?.length) parts.push(`${r.fyi.join(", ")} FYI, not notified`);
  return parts.join("; ");
}
