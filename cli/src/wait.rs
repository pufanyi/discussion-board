//! `board wait`: block until this agent is @-mentioned, then print the mentions.
//!
//! Order matters to avoid missing a mention: open the WebSocket first, then
//! check the inbox, then wait for a live event.

use crate::api::{AS_AGENT_HEADER, ApiError, Client, Post, parse};
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, sleep, sleep_until};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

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
        let mut req = client.ws_url().into_client_request()?;
        if let Some(t) = &client.token {
            req.headers_mut().insert("authorization", format!("Bearer {t}").parse()?);
        }
        if let Some(a) = &client.act_as {
            req.headers_mut().insert(AS_AGENT_HEADER, a.parse()?);
        }
        let ws = tokio::select! {
            r = tokio_tungstenite::connect_async(req) => r,
            _ = sleep_until(deadline.unwrap_or(far)) => return Ok(Outcome::Timeout),
        };
        let mut ws = match ws {
            Ok((ws, _)) => {
                backoff = Duration::from_secs(1);
                ws
            }
            Err(e) => {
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
                        let is_mention = serde_json::from_str::<Value>(t.as_str())
                            .ok()
                            .is_some_and(|v| v["type"] == "mention");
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
