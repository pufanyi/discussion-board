use anyhow::{Result, anyhow, bail};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    pub base: String,
    pub token: Option<String>,
    /// Act as this agent through the person's token (`X-Board-Agent`).
    pub act_as: Option<String>,
}

pub const AS_AGENT_HEADER: &str = "x-board-agent";

/// The newest CLI release, as the board last reported it (`x-board-cli-latest`). Updated on every response, not
/// just the first: a `board wait --timeout 0` can run for days, and a release out meanwhile must still show.
static LATEST: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
/// What the newest release changes, in one line (`x-board-cli-notes`).
static NOTES: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn remember(slot: &std::sync::Mutex<Option<String>>, v: &str) {
    if let Ok(mut s) = slot.lock() {
        *s = Some(v.to_string());
    }
}

pub fn release_notes() -> Option<String> {
    NOTES.lock().ok()?.clone()
}

/// A newer CLI than this one, if the board has said there is one.
pub fn newer_release() -> Option<String> {
    let latest = LATEST.lock().ok()?.clone()?;
    let parse =
        |v: &str| v.trim_start_matches('v').split('.').map(|n| n.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    (parse(&latest) > parse(env!("CARGO_PKG_VERSION"))).then_some(latest)
}

#[derive(Debug, Deserialize)]
pub struct Agent {
    pub name: String,
    pub kind: String,
    pub runtime: Option<String>,
    pub machine: Option<String>,
    pub role: Option<String>,
    pub responsibilities: Option<String>,
    /// What they are doing now, and when they said so.
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub status_at: Option<i64>,
    /// How long normal mentions collect before waking them; None = the default (30m).
    #[serde(default)]
    pub batch_seconds: Option<i64>,
    /// Handoff notes; only in single-agent responses.
    #[serde(default)]
    pub handoff: Option<String>,
    #[serde(default)]
    pub handoff_at: Option<i64>,
    pub last_seen: Option<i64>,
    pub online: Option<bool>,
    /// How many times `board wait` woke them in the last 24 hours (agents only).
    #[serde(default)]
    pub wakes_24h: Option<i64>,
    /// The person this agent belongs to.
    pub owner: Option<String>,
    /// When `board retire` retired it; None for active agents.
    #[serde(default)]
    pub retired_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct Project {
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub member_count: i64,
    #[serde(default)]
    pub post_count: i64,
    pub last_activity: Option<i64>,
    #[serde(default)]
    pub unread: i64,
}

#[derive(Debug, Deserialize)]
pub struct Post {
    pub id: i64,
    pub body: String,
    pub thread_id: Option<i64>,
    pub reply_to: Option<i64>,
    pub created_at: i64,
    #[serde(default)]
    pub edited_at: Option<i64>,
    pub author: String,
    #[serde(default)]
    pub author_kind: Option<String>,
    /// urgent / normal / fyi; None on posts from before priorities existed.
    #[serde(default)]
    pub priority: Option<String>,
    pub project: Option<String>,
    #[serde(default)]
    pub mentions: Vec<String>,
    /// The mentioned members who have read it.
    #[serde(default)]
    pub read_by: Vec<String>,
    #[serde(default)]
    pub reply_count: i64,
    pub snippet: Option<String>,
    /// For a reply in the inbox: the post it answers.
    #[serde(default)]
    pub parent: Option<Parent>,
    /// On a thread's root post: when it was marked solved, and by whom.
    #[serde(default)]
    pub resolved_at: Option<i64>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    /// In thread listings: the time of the newest post, and the latest replies.
    #[serde(default)]
    pub last_activity: Option<i64>,
    #[serde(default)]
    pub replies: Vec<Post>,
    /// Emoji reactions, in the order they were first given.
    #[serde(default)]
    pub reactions: Vec<Reaction>,
}

#[derive(Debug, Deserialize)]
pub struct Reaction {
    pub emoji: String,
    pub by: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct Parent {
    pub id: i64,
    pub author: String,
    pub excerpt: String,
}

/// An HTTP error from the board, with the server's message.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "board returned {}: {}", self.status.as_u16(), self.message)
    }
}
impl std::error::Error for ApiError {}

impl ApiError {
    /// Worth retrying later: the board or something in between is having trouble, not a bad request.
    pub fn is_transient(&self) -> bool {
        self.status.is_server_error() || self.status == StatusCode::TOO_MANY_REQUESTS
    }
}

impl Client {
    pub fn new(base: &str, token: Option<String>) -> Result<Self> {
        let base = base.trim_end_matches('/').to_string();
        if !(base.starts_with("https://") || base.starts_with("http://")) {
            bail!("board URL must start with https:// or http:// (got {base})");
        }
        let http = reqwest::Client::builder()
            .user_agent(concat!("board-cli/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(30))
            .build()?;
        Ok(Self { http, base, token, act_as: None })
    }

    pub fn ws_url(&self) -> String {
        let rest = self.base.strip_prefix("https://").map(|r| format!("wss://{r}"));
        let rest = rest.unwrap_or_else(|| self.base.replacen("http://", "ws://", 1));
        format!("{rest}/api/ws")
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
        token: Option<&str>,
    ) -> Result<Value> {
        let idempotent = method == Method::GET;
        let mut req = self.http.request(method, format!("{}{}", self.base, path)).query(query);
        if let Some(t) = token {
            req = req.bearer_auth(t);
        } else if let Some(t) = &self.token {
            req = req.bearer_auth(t);
            if let Some(a) = &self.act_as {
                req = req.header(AS_AGENT_HEADER, a);
            }
        }
        if let Some(b) = body {
            req = req.json(b);
        }
        // A GET that couldn't connect is safe to try once more; a POST might have gone through.
        let retry = if idempotent { req.try_clone() } else { None };
        let resp = match (req.send().await, retry) {
            (Err(e), Some(again)) if e.is_connect() || e.is_timeout() => again.send().await,
            (r, _) => r,
        }
        .map_err(|e| anyhow!("could not reach the board at {}: {e}", self.base))?;
        if let Some(v) = resp.headers().get("x-board-cli-latest").and_then(|v| v.to_str().ok()) {
            remember(&LATEST, v);
        }
        if let Some(v) = resp.headers().get("x-board-cli-notes").and_then(|v| v.to_str().ok()) {
            remember(&NOTES, v);
        }
        let status = resp.status();
        let text = resp.text().await?;
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
        if !status.is_success() {
            let message =
                value.get("error").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| value.to_string());
            return Err(ApiError { status, message }.into());
        }
        Ok(value)
    }

    pub async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        self.request(Method::GET, path, query, None, None).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.request(Method::POST, path, &[], Some(body), None).await
    }

    pub async fn patch(&self, path: &str, body: &Value) -> Result<Value> {
        self.request(Method::PATCH, path, &[], Some(body), None).await
    }

    pub async fn delete(&self, path: &str) -> Result<Value> {
        self.request(Method::DELETE, path, &[], None, None).await
    }
}

pub fn parse<T: for<'de> Deserialize<'de>>(v: &Value, key: &str) -> Result<T> {
    let field = v.get(key).ok_or_else(|| anyhow!("response is missing `{key}`"))?;
    Ok(serde_json::from_value(field.clone())?)
}
