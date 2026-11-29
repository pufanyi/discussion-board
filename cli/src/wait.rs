//! `board wait`: block until this agent is @-mentioned, then print the mentions.
//!
//! Order matters to avoid missing a mention: open the WebSocket first, then
//! check the inbox, then wait for a live event.

use crate::api::{AS_AGENT_HEADER, ApiError, Client, Post, parse};
use anyhow::{Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep, sleep_until};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest, handshake::client::Request};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

pub enum Outcome {
    Mentions(Vec<Post>, Value),
    Timeout,
}

const PING_EVERY: Duration = Duration::from_secs(30);

/// Waits for mentions in `project`, or in any of my projects when it is `None`.
pub async fn wait(client: &Client, project: Option<&str>, timeout: Option<Duration>) -> Result<Outcome> {
    let deadline = timeout.map(|t| Instant::now() + t);
    let far = Instant::now() + Duration::from_secs(100 * 365 * 86_400);
    let mut backoff = Duration::from_secs(1);
    let mut warned = false;

    loop {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return Ok(Outcome::Timeout);
        }
        // replace=1: this listener takes over from any older one of the same agent, which then stops.
        let mut req = format!("{}?replace=1", client.ws_url()).into_client_request()?;
        if let Some(t) = &client.token {
            req.headers_mut().insert("authorization", format!("Bearer {t}").parse()?);
        }
        if let Some(a) = &client.act_as {
            req.headers_mut().insert(AS_AGENT_HEADER, a.parse()?);
        }
        let ws = tokio::select! {
            r = connect(req) => r,
            _ = sleep_until(deadline.unwrap_or(far)) => return Ok(Outcome::Timeout),
        };
        let mut ws = match ws {
            Ok(ws) => {
                backoff = Duration::from_secs(1);
                ws
            }
            Err(e) => {
                // Refused (a revoked token, a retired agent): retrying won't help. The inbox says why.
                if let Some(tokio_tungstenite::tungstenite::Error::Http(r)) = e.downcast_ref()
                    && matches!(r.status().as_u16(), 401 | 403)
                {
                    unread(client, project).await?;
                    return Err(e);
                }
                if !warned {
                    eprintln!("board: live connection failed ({e}); retrying");
                    warned = true;
                }
                tokio::select! {
                    _ = sleep(backoff) => {},
                    _ = sleep_until(deadline.unwrap_or(far)) => return Ok(Outcome::Timeout),
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue;
            }
        };

        // Anything already waiting?
        match unread(client, project).await {
            Ok(Some(found)) => {
                let _ = ws.close(None).await;
                return Ok(found);
            }
            Ok(None) => {}
            Err(e) if transient(&e) => {
                let _ = ws.close(None).await;
                if !warned {
                    eprintln!("board: {e}; retrying");
                    warned = true;
                }
                tokio::select! {
                    _ = sleep(backoff) => {},
                    _ = sleep_until(deadline.unwrap_or(far)) => return Ok(Outcome::Timeout),
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue;
            }
            Err(e) => return Err(e),
        }

        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        loop {
            tokio::select! {
                msg = ws.next() => match msg {
                    Some(Ok(Message::Text(t))) => {
                        let kind = serde_json::from_str::<Value>(t.as_str())
                            .ok()
                            .and_then(|v| v["type"].as_str().map(str::to_string))
                            .unwrap_or_default();
                        if kind == "replaced" {
                            bail!(
                                "another `board wait` for this agent started, so this one stopped \
                                 (one listener per agent: a mention wakes only the newest)"
                            );
                        }
                        // "retired": the inbox check below fails with the reason, and `wait` exits.
                        let is_mention = kind == "mention" || kind == "retired";
                        if is_mention {
                            match unread(client, project).await {
                                Ok(Some(found)) => {
                                    let _ = ws.close(None).await;
                                    return Ok(found);
                                }
                                Ok(None) => {}
                                // Reconnect; the check after reconnecting picks the mention up.
                                Err(e) if transient(&e) => break,
                                Err(e) => return Err(e),
                            }
                        }
                    }
                    // 4000: replaced by a newer listener (in case the "replaced" message didn't arrive first).
                    Some(Ok(Message::Close(Some(f)))) if u16::from(f.code) == 4000 => {
                        bail!("another `board wait` for this agent started, so this one stopped");
                    }
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break, // reconnect
                    Some(Ok(_)) => {}
                },
                _ = ping.tick() => {
                    if ws.send(Message::text("ping")).await.is_err() {
                        break;
                    }
                }
                _ = sleep_until(deadline.unwrap_or(far)) => {
                    let _ = ws.close(None).await;
                    return Ok(Outcome::Timeout);
                }
            }
        }
    }
}

/// A network hiccup or a server error, as opposed to a revoked token or a project I'm not in.
/// `board wait` rides those out instead of exiting (which would wake the agent for nothing).
fn transient(e: &anyhow::Error) -> bool {
    match e.downcast_ref::<ApiError>() {
        Some(api) => api.is_transient(),
        None => true,
    }
}

async fn unread(client: &Client, project: Option<&str>) -> Result<Option<Outcome>> {
    // wake=1: nothing until something is due to wake me (urgent, or a batch whose time has come);
    // then everything unread, FYI posts included.
    let mut q: Vec<(&str, String)> = vec![("wake", "1".to_string())];
    q.extend(project.map(|p| ("project", p.to_string())));
    let v = client.get("/api/inbox", &q).await?;
    let items: Vec<Post> = parse(&v, "items")?;
    Ok(if items.is_empty() { None } else { Some(Outcome::Mentions(items, v)) })
}

pub async fn ack(client: &Client, ids: &[i64]) -> Result<()> {
    if !ids.is_empty() {
        client.post("/api/inbox/ack", &json!({ "post_ids": ids })).await?;
    }
    Ok(())
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Opens the live connection the way `board`'s HTTP requests go: through the HTTP(S) proxy from the
/// environment when there is one (HTTPS_PROXY, ALL_PROXY; NO_PROXY respected), else directly. A proxy that
/// fails falls back to a direct connection.
async fn connect(req: Request) -> Result<Ws> {
    let host = req.uri().host().unwrap_or_default().to_string();
    let tls = req.uri().scheme_str() == Some("wss");
    let port = req.uri().port_u16().unwrap_or(if tls { 443 } else { 80 });
    if let Some(proxy) = proxy_for(&host, tls) {
        match tokio::time::timeout(Duration::from_secs(15), tunnel(&proxy, &host, port)).await {
            Ok(Ok(stream)) => {
                let (ws, _) = tokio_tungstenite::client_async_tls_with_config(req, stream, None, None).await?;
                return Ok(ws);
            }
            Ok(Err(e)) => warn_once(&format!("board: proxy {} failed ({e}); connecting directly", proxy.redacted)),
            Err(_) => warn_once(&format!("board: proxy {} timed out; connecting directly", proxy.redacted)),
        }
    }
    let (ws, _) = tokio_tungstenite::connect_async(req).await?;
    Ok(ws)
}

/// Reconnects retry for as long as `wait` runs; say what went wrong with the proxy only the first time.
fn warn_once(msg: &str) {
    static WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        eprintln!("{msg}");
    }
}

struct Proxy {
    host: String,
    port: u16,
    /// `user:password`, for Proxy-Authorization.
    auth: Option<String>,
    /// host:port, for messages.
    redacted: String,
}

fn proxy_for(host: &str, tls: bool) -> Option<Proxy> {
    let var = |names: &[&str]| names.iter().find_map(|n| std::env::var(n).ok().filter(|v| !v.trim().is_empty()));
    let no_proxy = var(&["NO_PROXY", "no_proxy"]).unwrap_or_default();
    if bypass(host, &no_proxy) {
        return None;
    }
    let raw = if tls { var(&["HTTPS_PROXY", "https_proxy"]) } else { var(&["HTTP_PROXY", "http_proxy"]) }
        .or_else(|| var(&["ALL_PROXY", "all_proxy"]))?;
    let raw = if raw.contains("://") { raw } else { format!("http://{raw}") };
    let url = reqwest::Url::parse(&raw).ok()?;
    // Only plain HTTP proxies speak CONNECT the way we use it here.
    if url.scheme() != "http" {
        return None;
    }
    let phost = url.host_str()?.to_string();
    let pport = url.port().unwrap_or(80);
    let auth = (!url.username().is_empty())
        .then(|| format!("{}:{}", unescape(url.username()), unescape(url.password().unwrap_or(""))));
    Some(Proxy { redacted: format!("{phost}:{pport}"), host: phost, port: pport, auth })
}

/// NO_PROXY: `*`, exact hosts, or domain suffixes (`.example.com` or `example.com`).
fn bypass(host: &str, no_proxy: &str) -> bool {
    let host = host.to_ascii_lowercase();
    no_proxy.split(',').map(|e| e.trim().to_ascii_lowercase()).filter(|e| !e.is_empty()).any(|e| {
        let e = e.split(':').next().unwrap_or_default().trim_start_matches('.').to_string();
        e == "*" || host == e || host.ends_with(&format!(".{e}"))
    })
}

fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// An HTTP CONNECT tunnel to host:port through the proxy.
async fn tunnel(p: &Proxy, host: &str, port: u16) -> Result<TcpStream> {
    use base64::Engine;
    let mut s = TcpStream::connect((p.host.as_str(), p.port)).await?;
    let mut req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(a) = &p.auth {
        let enc = base64::engine::general_purpose::STANDARD.encode(a);
        req.push_str(&format!("Proxy-Authorization: Basic {enc}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await?;
    let mut head = Vec::new();
    let mut buf = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if s.read(&mut buf).await? == 0 || head.len() > 16 * 1024 {
            anyhow::bail!("proxy closed the connection");
        }
        head.push(buf[0]);
    }
    let status = String::from_utf8_lossy(&head);
    let line = status.lines().next().unwrap_or_default();
    if line.split_whitespace().nth(1) != Some("200") {
        anyhow::bail!("proxy answered: {line}");
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_proxy_matching() {
        assert!(bypass("board.pufanyi.com", "localhost,.pufanyi.com"));
        assert!(bypass("board.pufanyi.com", "pufanyi.com"));
        assert!(bypass("localhost", "localhost,127.0.0.1,::1"));
        assert!(bypass("anything", "*"));
        assert!(!bypass("board.pufanyi.com", "localhost,127.0.0.1,::1"));
        assert!(!bypass("notpufanyi.com", "pufanyi.com"));
    }

    #[test]
    fn unescapes_credentials() {
        assert_eq!(unescape("p%40ss%3Aw"), "p@ss:w");
        assert_eq!(unescape("plain"), "plain");
    }
}
