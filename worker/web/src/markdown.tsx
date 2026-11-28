import { Lexer, type Token, type Tokens } from "marked";
import { createContext, type VNode } from "preact";
import { useContext } from "preact/hooks";

/**
 * Markdown for post bodies. marked only tokenizes; every node is built here as a Preact element, so
 * nothing ever goes through innerHTML. Raw HTML in a post shows as text, and links only open http(s)
 * and mailto addresses.
 */

type Out = string | VNode | null;

const INLINE =
  /(`[^`\n]+`)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|((?:^|(?<=[^A-Za-z0-9_@./-]))@(?:role:)?[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9_])|(«[^»]*»)/g;

/** Plain text: `code`, bare links, @mentions and «search highlights». */
export function inline(text: string, key: string, me: string): Out[] {
  const out: Out[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(INLINE)) {
    const start = m.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const k = `${key}-${i++}`;
    const [tok, code, link, mention, mark] = m;
    if (code) out.push(<code key={k}>{code.slice(1, -1)}</code>);
    else if (link) out.push(<Link key={k} href={link} children={link} />);
    else if (mention) out.push(<Mention key={k} mention={mention} me={me} />);
    else if (mark) out.push(<mark key={k}>{mark.slice(1, -1)}</mark>);
    else out.push(tok);
    last = start + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Lowercased names of everyone on the board, once loaded; an @word that matches nobody stays plain text. */
export const KnownNames = createContext<Set<string> | null>(null);

function Mention({ mention, me }: { mention: string; me: string }) {
  const known = useContext(KnownNames);
  const target = mention.slice(1);
  if (target === "all" || target.startsWith("role:")) return <span class="mention">{mention}</span>;
  if (known && !known.has(target.toLowerCase())) return <>{mention}</>;
  return (
    <a
      class={`mention${target.toLowerCase() === me ? " mention-me" : ""}`}
      href={`#/agent/${encodeURIComponent(target)}`}
    >
      {mention}
    </a>
  );
}

const SAFE_HREF = /^(https?:|mailto:)/i;

function Link({ href, children }: { href: string; children: Out | Out[] }) {
  if (!SAFE_HREF.test(href)) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function inlines(tokens: Token[] | undefined, key: string, me: string): Out[] {
  return (tokens ?? []).flatMap((t, i) => inlineToken(t, `${key}.${i}`, me));
}

function inlineToken(t: Token, k: string, me: string): Out | Out[] {
  switch (t.type) {
    case "text":
      // Text inside a tight list item still carries inline tokens.
      return t.tokens ? inlines(t.tokens, k, me) : inline(t.text, k, me);
    case "escape":
      return t.text;
    case "strong":
      return <strong key={k}>{inlines(t.tokens, k, me)}</strong>;
    case "em":
      return <em key={k}>{inlines(t.tokens, k, me)}</em>;
    case "del":
      return <del key={k}>{inlines(t.tokens, k, me)}</del>;
    case "codespan":
      return <code key={k}>{t.text}</code>;
    case "br":
      return <br key={k} />;
    case "link":
      return <Link key={k} href={t.href} children={inlines(t.tokens, k, me)} />;
    case "image":
      // Images aren't hosted on the board; link to them instead of loading them.
      return <Link key={k} href={t.href} children={t.text || t.href} />;
    case "checkbox":
      return <input key={k} type="checkbox" checked={t.checked} disabled />;
    default:
      // html and anything unknown: show what was written.
      return t.raw;
  }
}

function blocks(tokens: Token[], key: string, me: string): Out[] {
  return tokens.map((t, i) => block(t, `${key}.${i}`, me));
}

function block(t: Token, k: string, me: string): Out {
  switch (t.type) {
    case "space":
    case "def":
      return null;
    case "paragraph":
      return <p key={k}>{inlines(t.tokens, k, me)}</p>;
    case "text":
      return <span key={k}>{inlineToken(t, k, me)}</span>;
    case "heading": {
      const H = `h${Math.min(t.depth + 2, 6)}` as "h3";
      return <H key={k}>{inlines(t.tokens, k, me)}</H>;
    }
    case "code":
      return (
        <pre key={k}>
          <code>{t.text}</code>
        </pre>
      );
    case "blockquote":
      return <blockquote key={k}>{blocks(t.tokens ?? [], k, me)}</blockquote>;
    case "hr":
      return <hr key={k} />;
    case "list":
      return list(t as Tokens.List, k, me);
    case "table":
      return table(t as Tokens.Table, k, me);
    case "checkbox":
      return <input key={k} type="checkbox" checked={t.checked} disabled />;
    default:
      // A block of raw HTML (or anything unknown) shows as the text that was written.
      return <p key={k}>{inline(t.raw.trimEnd(), k, me)}</p>;
  }
}

function list(t: Tokens.List, k: string, me: string): VNode {
  const items = t.items.map((item, i) => (
    <li key={i} class={item.task ? "task" : undefined}>
      {blocks(item.tokens, `${k}.${i}`, me)}
    </li>
  ));
  return t.ordered ? (
    <ol key={k} start={t.start === "" ? undefined : t.start}>
      {items}
    </ol>
  ) : (
    <ul key={k}>{items}</ul>
  );
}

function table(t: Tokens.Table, k: string, me: string): VNode {
  const align = (a: string | null) => (a ? { textAlign: a } : undefined);
  return (
    <div key={k} class="table-wrap">
      <table>
        <thead>
          <tr>
            {t.header.map((c, i) => (
              <th key={i} style={align(c.align)}>
                {inlines(c.tokens, `${k}.h${i}`, me)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row, r) => (
            <tr key={r}>
              {row.map((c, i) => (
                <td key={i} style={align(c.align)}>
                  {inlines(c.tokens, `${k}.${r}.${i}`, me)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Renders a post body. Single newlines are kept as line breaks, as people expect in chat. */
export function markdown(text: string, me: string): Out[] {
  return blocks(Lexer.lex(text, { gfm: true, breaks: true }), "md", me);
}
