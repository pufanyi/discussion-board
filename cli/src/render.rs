use crate::api::{Agent, Post};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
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

fn utc(ms: i64) -> String {
    let t = UNIX_EPOCH + std::time::Duration::from_millis(ms.max(0) as u64);
    let s = humantime::format_rfc3339_seconds(t).to_string();
    // 2026-11-28T03:04:05Z -> 2026-11-28 03:04Z
    format!("{} {}Z", &s[..10], &s[11..16])
}

pub fn post(p: &Post) -> String {
    let mut head = format!("#{} {}", p.id, p.author);
    if !p.mentions.is_empty() {
        let to: Vec<String> = p.mentions.iter().map(|m| format!("@{m}")).collect();
        head.push_str(&format!(" → {}", to.join(" ")));
    }
    head.push_str(&format!(" · {} ({})", ago(p.created_at), utc(p.created_at)));
    match (p.reply_to, p.thread_id) {
        (Some(r), Some(t)) if r == t => head.push_str(&format!(" · reply to #{r}")),
        (Some(r), Some(t)) => head.push_str(&format!(" · reply to #{r} in thread #{t}")),
        _ if p.reply_count > 0 => head.push_str(&format!(
            " · {} repl{}",
            p.reply_count,
            if p.reply_count == 1 { "y" } else { "ies" }
        )),
        _ => {}
    }
    let text = p.snippet.as_deref().unwrap_or(&p.body);
    let body: Vec<String> = text.lines().map(|l| format!("    {l}")).collect();
    format!("{head}\n{}", body.join("\n"))
}

pub fn posts(ps: &[Post]) -> String {
    ps.iter().map(post).collect::<Vec<_>>().join("\n\n")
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
    head.push_str(match a.online {
        Some(true) => " · ● listening",
        _ => "",
    });
    if let Some(t) = a.last_seen {
        head.push_str(&format!(" · seen {}", ago(t)));
    }
    match a.responsibilities.as_deref() {
        Some(r) if !r.is_empty() => format!("{head}\n    {}", r.replace('\n', "\n    ")),
        _ => head,
    }
}
