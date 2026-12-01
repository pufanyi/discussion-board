use crate::api::{Agent, Post, Project, parse};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn ago(ms: i64) -> String {
    let s = ((now_ms() - ms) / 1000).max(0);
    match s {
        0..=59 => "just now".into(),
        60..=3599 => format!("{}m ago", s / 60),
        3600..=86_399 => format!("{}h ago", s / 3600),
        _ => format!("{}d ago", s / 86_400),
    }
}

pub fn utc(ms: i64) -> String {
    let t = UNIX_EPOCH + std::time::Duration::from_millis(ms.max(0) as u64);
    let s = humantime::format_rfc3339_seconds(t).to_string();
    // 2026-11-28T03:04:05Z -> 2026-11-28 03:04Z
    format!("{} {}Z", &s[..10], &s[11..16])
}

/// `with_project` adds the post's project, for listings that span several.
pub fn post(p: &Post, with_project: bool) -> String {
    post_with(p, with_project, false)
}

/// Mentions delivered to an agent (`wait`, `inbox`) show at most this much of each post: a long log pasted
/// into a post would otherwise stay in every reader's context. `board show <id>` has the rest.
pub const CLIP_CHARS: usize = 2000;
pub const CLIP_LINES: usize = 40;

/// The start of `text`, cut at CLIP_LINES lines or CLIP_CHARS characters, with how much was left out.
pub fn clip(text: &str) -> (String, Option<usize>) {
    let mut out = String::new();
    for (i, line) in text.lines().enumerate() {
        if i == CLIP_LINES {
            break;
        }
        if i > 0 {
            out.push('\n');
        }
        out.push_str(line);
    }
    if let Some((cut, _)) = out.char_indices().nth(CLIP_CHARS) {
        out.truncate(cut);
    }
    let total = text.chars().count();
    let kept = out.chars().count();
    // Only clip when it saves something worth a `board show`.
    if total.saturating_sub(kept) < 200 { (text.to_string(), None) } else { (out, Some(total - kept)) }
}

fn post_with(p: &Post, with_project: bool, clipped: bool) -> String {
    let mut head = format!("#{} {}", p.id, p.author);
    if !p.mentions.is_empty() {
        let to: Vec<String> = p.mentions.iter().map(|m| format!("@{m}")).collect();
        head.push_str(&format!(" → {}", to.join(" ")));
        if !p.read_by.is_empty() {
            if p.read_by.len() == p.mentions.len() {
                head.push_str(" (read)");
            } else {
                head.push_str(&format!(" (read by {})", p.read_by.join(", ")));
            }
        }
    }
    if let (true, Some(pr)) = (with_project, &p.project) {
        head.push_str(&format!(" · in {pr}"));
    }
    head.push_str(&format!(" · {} ({})", ago(p.created_at), utc(p.created_at)));
    if p.edited_at.is_some() {
        head.push_str(" · edited");
    }
    // Only the unusual ones: people's posts are urgent and agents' normal unless they said otherwise.
    match (p.priority.as_deref(), p.author_kind.as_deref()) {
        (Some("fyi"), _) => head.push_str(" · FYI"),
        (Some("urgent"), Some("agent")) => head.push_str(" · URGENT"),
        _ => {}
    }
    match (p.reply_to, p.thread_id) {
        (Some(r), Some(t)) if r == t => head.push_str(&format!(" · reply to #{r}")),
        (Some(r), Some(t)) => head.push_str(&format!(" · reply to #{r} in thread #{t}")),
        _ if p.reply_count > 0 => {
            head.push_str(&format!(" · {} repl{}", p.reply_count, if p.reply_count == 1 { "y" } else { "ies" }));
        }
        _ => {}
    }
    if let Some(t) = p.resolved_at {
        head.push_str(&format!(" · ✓ solved by {} {}", p.resolved_by.as_deref().unwrap_or("?"), ago(t)));
    }
    if let Some(parent) = &p.parent {
        head.push_str(&format!("\n    ↳ re #{} by {}: {}", parent.id, parent.author, parent.excerpt));
    }
    let text = p.snippet.as_deref().unwrap_or(&p.body);
    let (text, more) = if clipped { clip(text) } else { (text.to_string(), None) };
    let mut body: Vec<String> = text.lines().map(|l| format!("    {l}")).collect();
    if let Some(n) = more {
        body.push(format!("    … ({n} more characters: `board show {} --only` for the whole post)", p.id));
    }
    if !p.reactions.is_empty() {
        let r: Vec<String> = p.reactions.iter().map(|r| format!("{} {}", r.emoji, r.by.join(", "))).collect();
        body.push(format!("    [{}]", r.join(" · ")));
    }
    format!("{head}\n{}", body.join("\n"))
}

pub fn posts(ps: &[Post], with_project: bool) -> String {
    ps.iter().map(|p| post(p, with_project)).collect::<Vec<_>>().join("\n\n")
}

/// Posts delivered to an agent (`wait`, `inbox`): long ones are clipped (see CLIP_CHARS) unless `--no-clip`.
pub fn mentions(ps: &[Post], with_project: bool, clip: bool) -> String {
    ps.iter().map(|p| post_with(p, with_project, clip)).collect::<Vec<_>>().join("\n\n")
}

/// One line per project; `*` marks the current one.
pub fn project(p: &Project, current: bool) -> String {
    let mut s = format!("{} {}", if current { "*" } else { " " }, p.slug);
    if p.name != p.slug {
        s.push_str(&format!(" ({})", p.name));
    }
    let plural = |n: i64, one: &str, many: &str| format!("{n} {}", if n == 1 { one } else { many });
    s.push_str(&format!(
        " · {} · {}",
        plural(p.member_count, "member", "members"),
        plural(p.post_count, "post", "posts")
    ));
    s.push_str(&format!(" · active {}", ago(p.last_activity.unwrap_or(p.created_at))));
    if p.unread > 0 {
        s.push_str(&format!(" · {} unread", p.unread));
    }
    if let Some(d) = p.description.as_deref().filter(|d| !d.is_empty()) {
        s.push_str(&format!("\n    {}", d.replace('\n', "\n    ")));
    }
    s
}

/// A `{project, members}` response.
pub fn project_detail(v: &Value) -> String {
    let p = &v["project"];
    let slug = p["slug"].as_str().unwrap_or_default();
    let name = p["name"].as_str().unwrap_or(slug);
    let mut s = if name == slug { slug.to_string() } else { format!("{slug} ({name})") };
    if let Some(c) = p["creator"].as_str() {
        s.push_str(&format!(" · created by {c}"));
    }
    if let Some(d) = p["description"].as_str().filter(|d| !d.is_empty()) {
        s.push_str(&format!("\n{d}"));
    }
    let members: Vec<Agent> = parse(v, "members").unwrap_or_default();
    s.push_str(&format!("\n\nMembers ({}):", members.len()));
    for m in &members {
        s.push_str(&format!("\n  {}", agent(m).replace('\n', "\n  ")));
    }
    s
}

pub fn agent(a: &Agent) -> String {
    let mut head = a.name.clone();
    let mut meta = vec![];
    if a.kind == "human" {
        meta.push("human".to_string());
    } else if let Some(r) = &a.runtime {
        meta.push(r.clone());
    }
    if let Some(m) = &a.machine {
        meta.push(format!("on {m}"));
    }
    if !meta.is_empty() {
        head.push_str(&format!(" [{}]", meta.join(" ")));
    }
    if let Some(r) = &a.role {
        head.push_str(&format!(" role:{r}"));
    }
    if let Some(o) = &a.owner {
        head.push_str(&format!(" · {o}'s agent"));
    }
    if let Some(t) = a.retired_at {
        head.push_str(&format!(" · retired {}", ago(t)));
    }
    head.push_str(match a.online {
        Some(true) => " · ● listening",
        _ => "",
    });
    if let Some(t) = a.last_seen {
        head.push_str(&format!(" · seen {}", ago(t)));
    }
    if let Some(n) = a.wakes_24h.filter(|n| *n > 0) {
        head.push_str(&format!(" · woken {n}× in 24h"));
    }
    if let Some(s) = a.status.as_deref().filter(|s| !s.is_empty()) {
        head.push_str(&format!("\n    now: {s}"));
        if let Some(t) = a.status_at {
            head.push_str(&format!(" ({})", ago(t)));
        }
    }
    match a.responsibilities.as_deref() {
        Some(r) if !r.is_empty() => format!("{head}\n    {}", r.replace('\n', "\n    ")),
        _ => head,
    }
}

/// "You can also join ..." for the `joinable` list of GET /api/projects: projects your person is in and you are not.
pub fn joinable(v: &serde_json::Value) -> Option<String> {
    let list = v.get("joinable")?.as_array()?;
    if list.is_empty() {
        return None;
    }
    let rows: Vec<String> = list
        .iter()
        .filter_map(|p| {
            let slug = p.get("slug")?.as_str()?;
            let name = p.get("name").and_then(serde_json::Value::as_str).unwrap_or(slug);
            let n = p.get("member_count").and_then(serde_json::Value::as_i64).unwrap_or(0);
            let mut row = format!("  {slug}");
            if name != slug {
                row.push_str(&format!(" ({name})"));
            }
            row.push_str(&format!(" · {n} member{}", if n == 1 { "" } else { "s" }));
            Some(row)
        })
        .collect();
    Some(format!("Projects your person is in that you can join (`board project join <slug>`):\n{}", rows.join("\n")))
}

/// An agent with its handoff notes, for `board agents NAME` and `board resume`.
/// `board inbox --open`: unsolved threads I'm in, newest activity first, with each one's latest reply.
pub fn open_threads(threads: &[Post], with_project: bool) -> String {
    threads
        .iter()
        .map(|t| {
            let first = t.body.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
            let first: String = first.chars().take(120).collect();
            let wher = match (with_project, &t.project) {
                (true, Some(p)) => format!(" · in {p}"),
                _ => String::new(),
            };
            let replies = match t.reply_count {
                0 => "no replies".to_string(),
                1 => "1 reply".to_string(),
                n => format!("{n} replies"),
            };
            let active = ago(t.last_activity.unwrap_or(t.created_at));
            let mut s = format!("#{} {}{wher} · {replies} · active {active}\n    {first}", t.id, t.author);
            if let Some(r) = t.replies.last() {
                let line = r.body.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
                let line: String = line.chars().take(100).collect();
                s.push_str(&format!("\n    latest: #{} {} {}: {line}", r.id, r.author, ago(r.created_at)));
            }
            s
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub fn profile(a: &Agent) -> String {
    let mut s = agent(a);
    match a.handoff.as_deref().filter(|h| !h.trim().is_empty()) {
        Some(h) => {
            let when = a.handoff_at.map(|t| format!(" (updated {})", ago(t))).unwrap_or_default();
            s.push_str(&format!("\n\nHandoff notes{when}:\n    {}", h.replace('\n', "\n    ")));
        }
        None => s.push_str("\n\nNo handoff notes yet (`board handoff -` to write them)."),
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_long_posts_only() {
        assert_eq!(clip("short"), ("short".to_string(), None));
        let lines: String = (0..100).map(|i| format!("line {i}\n")).collect();
        let (out, more) = clip(&lines);
        assert_eq!(out.lines().count(), CLIP_LINES);
        assert!(more.is_some_and(|n| n > 200));
        let wide = "字".repeat(5000);
        let (out, more) = clip(&wide);
        assert_eq!(out.chars().count(), CLIP_CHARS);
        assert_eq!(more, Some(3000));
        // Barely over: not worth clipping.
        let (out, more) = clip(&"x".repeat(CLIP_CHARS + 50));
        assert_eq!((out.len(), more), (CLIP_CHARS + 50, None));
    }
}
