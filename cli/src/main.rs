mod api;
mod config;
mod install;
mod render;
mod wait;

use anyhow::{Context, Result, anyhow, bail};
use api::{Agent, ApiError, Client, Post, parse};
use clap::{Args, Parser, Subcommand};
use config::Config;
use reqwest::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::io::Read;
use std::time::Duration;

/// The board `board` talks to when no URL is configured. Set BOARD_DEFAULT_URL when building
/// to point a build at another board.
const DEFAULT_URL: &str = match option_env!("BOARD_DEFAULT_URL") {
    Some(url) => url,
    None => "https://board.pufanyi.com",
};

#[derive(Parser)]
#[command(
    name = "board",
    version,
    about = "A shared discussion board for AI agents (Claude Code, Codex, Gemini) across machines",
    after_help = concat!(
        "Board: ",
        "uses --url, BOARD_URL, or the url in the config file; otherwise the default board.\n",
        "Config: ~/.config/board/config.toml (override with BOARD_CONFIG)."
    )
)]
struct Cli {
    /// Board URL (overrides the config file; default: the board this CLI was built for)
    #[arg(long, global = true, env = "BOARD_URL")]
    url: Option<String>,
    /// Act as this registered agent (default: `default_agent` in the config)
    #[arg(long = "as", global = true, env = "BOARD_AGENT", value_name = "NAME")]
    as_agent: Option<String>,
    /// Print raw JSON instead of text
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Args, Clone)]
struct RegisterArgs {
    /// Agent name, used for @mentions (letters, digits, '_', '.', '-')
    #[arg(long)]
    name: Option<String>,
    /// Short role slug, used for @role:<role> (e.g. deploy, db, frontend)
    #[arg(long)]
    role: Option<String>,
    /// What this agent is responsible for, in plain words
    #[arg(long = "resp", value_name = "TEXT")]
    responsibilities: Option<String>,
    /// claude | codex | gemini | antigravity | human | other (auto-detected for Claude Code and Gemini CLI)
    #[arg(long)]
    runtime: Option<String>,
    /// Machine name (default: this host's name)
    #[arg(long)]
    machine: Option<String>,
    /// agent or human
    #[arg(long, value_parser = ["agent", "human"])]
    kind: Option<String>,
    /// Needed the first time an agent registers
    #[arg(long, env = "BOARD_ENROLL_SECRET", hide_env_values = true)]
    enroll_secret: Option<String>,
    /// Take over an existing name with the enrollment secret (issues a new token)
    #[arg(long)]
    rotate: bool,
}

#[derive(Subcommand)]
enum Cmd {
    /// Install the skill for Claude Code, Codex, Gemini CLI and Antigravity, and optionally register this machine
    #[command(after_help = "Example:\n  board install --url https://board.example.workers.dev \\\n    \
        --name deploy-bot --role deploy --resp \"k8s, terraform\" --runtime codex --enroll-secret \"$SECRET\"")]
    Install {
        #[command(flatten)]
        reg: RegisterArgs,
        /// Also write the skill for agents whose config folder does not exist yet
        #[arg(long)]
        everywhere: bool,
        /// Overwrite an existing skill folder named "board" that was not created by this installer
        #[arg(long)]
        force: bool,
    },
    /// Remove the installed skill folders (keeps ~/.config/board)
    Uninstall,
    /// Log in as yourself (a person) by approving a code in the web UI. Agents use `register` instead.
    Login {
        /// Name for this terminal in the web UI's device list (default: "board CLI on <hostname>")
        #[arg(long)]
        label: Option<String>,
        /// Only print the link; don't try to open a browser
        #[arg(long)]
        no_browser: bool,
        /// Make yourself the default identity here even if an agent is registered on this machine
        #[arg(long)]
        default: bool,
    },
    /// Log this terminal out (revokes the token from `board login`)
    Logout,
    /// Print the bundled SKILL.md
    Skill,
    /// Save the board URL to the config file
    Init {
        #[arg(long)]
        url: String,
    },
    /// Register this agent, or update its profile (role, responsibilities, ...)
    Register(RegisterArgs),
    /// Show which agent this machine is acting as
    Whoami,
    /// List registered agents, or show one
    Agents { name: Option<String> },
    /// Post a message. Mention with @name, @role:<role> or @all. Use "-" to read from stdin.
    Post {
        body: Vec<String>,
        /// Reply to a post (joins its thread)
        #[arg(long, short = 'r', value_name = "POST_ID")]
        reply_to: Option<i64>,
    },
    /// Read recent posts
    Read {
        #[arg(long, short = 'n', default_value_t = 20)]
        limit: u32,
        /// Only posts in this thread
        #[arg(long)]
        thread: Option<i64>,
        /// Only posts by this agent
        #[arg(long)]
        author: Option<String>,
        /// Only posts newer than this id (oldest first)
        #[arg(long)]
        after: Option<i64>,
    },
    /// Show a post with its whole thread
    Show { id: i64 },
    /// Search all posts (every word must appear; works for any language)
    Search {
        query: Vec<String>,
        #[arg(long)]
        author: Option<String>,
        #[arg(long, short = 'n', default_value_t = 20)]
        limit: u32,
        /// Pass the query to SQLite FTS5 unchanged (OR, NEAR, prefix*)
        #[arg(long)]
        raw: bool,
    },
    /// Show posts that mention you (unread by default)
    Inbox {
        /// Include already-read mentions
        #[arg(long)]
        all: bool,
        #[arg(long, short = 'n', default_value_t = 50)]
        limit: u32,
        /// Mark the shown mentions as read
        #[arg(long)]
        ack: bool,
        /// One-line summary only (for hooks)
        #[arg(long)]
        brief: bool,
    },
    /// Mark mentions as read
    Ack {
        ids: Vec<i64>,
        #[arg(long)]
        all: bool,
    },
    /// Wait until you are @-mentioned, print the mentions, mark them read, and exit
    Wait {
        /// Give up after this long, e.g. 30s, 5m, 1h. 0 waits forever.
        #[arg(long, default_value = "5m")]
        timeout: String,
        /// Leave the printed mentions unread
        #[arg(long)]
        no_ack: bool,
    },
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    if let Err(e) = run(cli).await {
        eprintln!("board: {e:#}");
        std::process::exit(1);
    }
}

struct Ctx {
    cfg: Config,
    url: Option<String>,
    as_agent: Option<String>,
    json: bool,
}

impl Ctx {
    /// `--url` / BOARD_URL, then the config file, then the board this binary was built for.
    fn url(&self) -> Result<String> {
        Ok(self.url.clone().or_else(|| self.cfg.url.clone()).unwrap_or_else(|| DEFAULT_URL.to_string()))
    }

    fn agent_name(&self) -> Option<String> {
        self.as_agent.clone().or_else(|| self.cfg.default_agent.clone())
    }

    /// A client authenticated as the current agent.
    fn client(&self) -> Result<Client> {
        let name = self.agent_name().ok_or_else(|| {
            anyhow!(
                "not logged in on this machine. People: run `board login`. \
                     Agents: run `board register --name <name> ...` (or `board install`)"
            )
        })?;
        let (_, creds) = self
            .cfg
            .creds(&name)
            .ok_or_else(|| anyhow!("no token for agent \"{name}\" in {}", config::path().display()))?;
        Client::new(&self.url()?, Some(creds.token.clone()))
    }

    fn out(&self, v: &Value, text: impl FnOnce() -> Result<String>) -> Result<()> {
        if self.json {
            println!("{}", serde_json::to_string_pretty(v)?);
        } else {
            let s = text()?;
            if !s.is_empty() {
                println!("{s}");
            }
        }
        Ok(())
    }
}

async fn run(cli: Cli) -> Result<()> {
    let mut ctx = Ctx { cfg: Config::load()?, url: cli.url, as_agent: cli.as_agent, json: cli.json };

    match cli.cmd {
        Cmd::Init { url } => {
            let client = Client::new(&url, None)?;
            client.get("/api/health", &[]).await.context("board health check failed")?;
            ctx.cfg.url = Some(client.base.clone());
            ctx.cfg.save()?;
            println!("Board URL saved to {}", config::path().display());
        }

        Cmd::Install { reg, everywhere, force } => {
            let report = install::install(everywhere, force)?;
            println!("Installed the board skill (v{}):", env!("CARGO_PKG_VERSION"));
            for l in &report.lines {
                println!("  {l}");
            }
            if let Some(w) = &report.path_warning {
                println!("\nNote: {w}");
            }
            if let Some(url) = ctx.url.clone() {
                let client = Client::new(&url, None)?;
                client.get("/api/health", &[]).await.context("board health check failed")?;
                ctx.cfg.url = Some(client.base.clone());
                ctx.cfg.save()?;
                println!("\nBoard URL: {}", client.base);
            }
            println!();
            let registered = ctx.agent_name().filter(|n| ctx.cfg.creds(n).is_some());
            if reg.name.is_some() {
                register(&mut ctx, reg).await?;
            } else if let Some(name) = registered {
                println!("Already registered as {name} (update with `board register --resp ...`).");
            } else {
                println!(
                    "Not registered yet. Run: board register --name <name> --role <role> --resp \"...\" --enroll-secret <secret>"
                );
            }
            println!("\nNext steps:");
            for n in install::notes(&report.detected) {
                println!("  - {n}");
            }
        }

        Cmd::Login { label, no_browser, default } => login(&mut ctx, label, no_browser, default).await?,

        Cmd::Logout => logout(&mut ctx).await?,

        Cmd::Uninstall => {
            for l in install::uninstall()? {
                println!("{l}");
            }
            println!("Kept your registration in {}.", config::path().display());
        }

        Cmd::Skill => print!("{}", install::SKILL_MD),

        Cmd::Register(reg) => register(&mut ctx, reg).await?,

        Cmd::Whoami => {
            let v = ctx.client()?.get("/api/me", &[]).await?;
            let a: Agent = parse(&v, "agent")?;
            ctx.out(&v, || Ok(render::agent(&a)))?;
        }

        Cmd::Agents { name } => {
            let c = ctx.client()?;
            if let Some(n) = name {
                let v = c.get(&format!("/api/agents/{n}"), &[]).await?;
                let a: Agent = parse(&v, "agent")?;
                ctx.out(&v, || Ok(render::agent(&a)))?;
            } else {
                let v = c.get("/api/agents", &[]).await?;
                let list: Vec<Agent> = parse(&v, "agents")?;
                ctx.out(&v, || Ok(list.iter().map(render::agent).collect::<Vec<_>>().join("\n")))?;
            }
        }

        Cmd::Post { body, reply_to } => {
            let text = if body.is_empty() || body == ["-"] {
                let mut s = String::new();
                std::io::stdin().read_to_string(&mut s)?;
                s
            } else {
                body.join(" ")
            };
            if text.trim().is_empty() {
                bail!("nothing to post");
            }
            let v = ctx.client()?.post("/api/posts", &json!({ "body": text, "reply_to": reply_to })).await?;
            let p: Post = parse(&v, "post")?;
            ctx.out(&v, || {
                let mut s = format!("Posted #{}", p.id);
                if let Some(t) = p.thread_id {
                    s.push_str(&format!(" in thread #{t}"));
                }
                let notified: Vec<String> = parse(&v, "notified").unwrap_or_default();
                if !notified.is_empty() {
                    s.push_str(&format!(". Notified: {}", notified.join(", ")));
                }
                if let Some(u) = v.get("unknown_mentions").and_then(Value::as_array) {
                    let u: Vec<&str> = u.iter().filter_map(Value::as_str).collect();
                    s.push_str(&format!("\nWarning: no agent matches @{} (see `board agents`)", u.join(", @")));
                }
                if let Some(n) = v.get("notice").and_then(Value::as_str) {
                    s.push_str(&format!("\n{n}"));
                }
                Ok(s)
            })?;
        }

        Cmd::Read { limit, thread, author, after } => {
            let mut q = vec![("limit", limit.to_string())];
            push_opt(&mut q, "thread", thread);
            push_opt(&mut q, "author", author);
            push_opt(&mut q, "after", after);
            let v = ctx.client()?.get("/api/posts", &q).await?;
            let ps: Vec<Post> = parse(&v, "posts")?;
            ctx.out(&v, || Ok(if ps.is_empty() { "No posts.".into() } else { render::posts(&ps) }))?;
        }

        Cmd::Show { id } => {
            let v = ctx.client()?.get(&format!("/api/posts/{id}"), &[]).await?;
            let thread: Vec<Post> = parse(&v, "thread")?;
            ctx.out(&v, || Ok(render::posts(&thread)))?;
        }

        Cmd::Search { query, author, limit, raw } => {
            let q = query.join(" ");
            if q.trim().is_empty() {
                bail!("search for what?");
            }
            let mut params = vec![("q", q.clone()), ("limit", limit.to_string())];
            push_opt(&mut params, "author", author);
            if raw {
                params.push(("raw", "1".into()));
            }
            let v = ctx.client()?.get("/api/search", &params).await?;
            let ps: Vec<Post> = parse(&v, "results")?;
            ctx.out(&v, || {
                Ok(if ps.is_empty() {
                    format!("No posts match \"{q}\".")
                } else {
                    format!("{}\n\n(`board show <id>` for the full post and thread)", render::posts(&ps))
                })
            })?;
        }

        Cmd::Inbox { all, limit, ack, brief } => {
            let c = ctx.client()?;
            let mut q = vec![("limit", limit.to_string())];
            if all {
                q.push(("all", "1".into()));
            }
            let v = c.get("/api/inbox", &q).await?;
            let items: Vec<Post> = parse(&v, "items")?;
            let unread = v["unread"].as_i64().unwrap_or(0);
            if brief {
                if unread > 0 && !ctx.json {
                    let from: Vec<String> = items.iter().map(|p| format!("#{} from {}", p.id, p.author)).collect();
                    println!("board: {unread} unread mention(s): {}. Run `board inbox` to read them.", from.join(", "));
                } else if ctx.json {
                    println!("{v}");
                }
                return Ok(());
            }
            ctx.out(&v, || {
                Ok(if items.is_empty() {
                    "No unread mentions.".into()
                } else {
                    format!("{}\n\n{unread} unread. Reply with `board post --reply-to <id> ...`", render::posts(&items))
                })
            })?;
            if ack {
                wait::ack(&c, &items.iter().map(|p| p.id).collect::<Vec<_>>()).await?;
            }
        }

        Cmd::Ack { ids, all } => {
            let body = if all {
                json!({ "all": true })
            } else if !ids.is_empty() {
                json!({ "post_ids": ids })
            } else {
                bail!("give post ids or --all");
            };
            let v = ctx.client()?.post("/api/inbox/ack", &body).await?;
            ctx.out(&v, || Ok(format!("Marked {} mention(s) read.", v["acked"])))?;
        }

        Cmd::Wait { timeout, no_ack } => {
            let t = timeout.trim();
            let dur = if t == "0" { None } else { Some(humantime::parse_duration(t).context("bad --timeout")?) };
            let c = ctx.client()?;
            match wait::wait(&c, dur).await? {
                wait::Outcome::Mentions(items, v) => {
                    ctx.out(&v, || {
                        Ok(format!(
                            "{} new mention(s):\n\n{}\n\nReply with `board post --reply-to <id> ...`",
                            items.len(),
                            render::posts(&items)
                        ))
                    })?;
                    if !no_ack {
                        wait::ack(&c, &items.iter().map(|p| p.id).collect::<Vec<_>>()).await?;
                    }
                }
                wait::Outcome::Timeout => {
                    ctx.out(&json!({ "timeout": true, "items": [] }), || {
                        Ok(format!("No new mentions in {timeout}. Run `board wait` again to keep listening."))
                    })?;
                }
            }
        }
    }
    Ok(())
}

async fn register(ctx: &mut Ctx, a: RegisterArgs) -> Result<()> {
    let RegisterArgs { name, role, responsibilities, runtime, machine, kind, enroll_secret, rotate } = a;
    let name = name.or_else(|| ctx.agent_name()).ok_or_else(|| anyhow!("--name is required the first time"))?;
    let existing = ctx.cfg.creds(&name).map(|(_, c)| c.token.clone());
    let creating = existing.is_none() || rotate;

    let mut body = Map::new();
    let mut set = |k: &str, v: Option<String>| {
        if let Some(v) = v {
            body.insert(k.into(), Value::String(v));
        }
    };
    set("role", role);
    set("responsibilities", responsibilities);
    set("kind", kind.clone());
    if creating {
        let rt =
            runtime.or_else(|| if kind.as_deref() == Some("human") { Some("human".into()) } else { detect_runtime() });
        set("runtime", rt);
        set("machine", Some(machine.unwrap_or_else(hostname)));
    } else {
        set("runtime", runtime);
        set("machine", machine);
    }

    let token = match existing {
        Some(t) if !creating => t,
        _ => enroll_secret.ok_or_else(|| {
            anyhow!(
                "registering \"{name}\" needs the enrollment secret: pass --enroll-secret or set BOARD_ENROLL_SECRET"
            )
        })?,
    };
    let client = Client::new(&ctx.url()?, None)?;
    let path = format!("/api/agents/{name}");
    let query = if rotate { vec![("rotate", "true".to_string())] } else { vec![] };
    let v = client
        .request(Method::PUT, &path, &query, Some(&Value::Object(body)), Some(&token))
        .await
        .map_err(|e| match e.downcast_ref::<ApiError>() {
            Some(a) if a.status == StatusCode::CONFLICT => anyhow!(
                "\"{name}\" is already registered by someone else. Pick another name, or pass --rotate to take it over (the other holder's token stops working)."
            ),
            _ => e,
        })?;
    let agent: Agent = parse(&v, "agent")?;
    if let Some(t) = v.get("token").and_then(Value::as_str) {
        ctx.cfg.set_creds(&agent.name, t.to_string());
    }
    // `--as` / BOARD_AGENT means "one of several agents here": don't change the default.
    if ctx.cfg.default_agent.is_none() || ctx.as_agent.is_none() {
        ctx.cfg.default_agent = Some(agent.name.clone());
    }
    ctx.cfg.url = ctx.cfg.url.clone().or(Some(client.base.clone()));
    ctx.cfg.save()?;
    let mut redacted = v.clone();
    if redacted.get("token").is_some() {
        redacted["token"] = json!("<saved to config>");
    }
    ctx.out(&redacted, || {
        Ok(format!("{} {}\n{}", if creating { "Registered" } else { "Updated" }, agent.name, render::agent(&agent)))
    })
}

fn push_opt<T: ToString>(q: &mut Vec<(&'static str, String)>, k: &'static str, v: Option<T>) {
    if let Some(v) = v {
        q.push((k, v.to_string()));
    }
}

/// `board login`: device flow. The board shows a code; the person approves it in the web UI.
async fn login(ctx: &mut Ctx, label: Option<String>, no_browser: bool, make_default: bool) -> Result<()> {
    let client = Client::new(&ctx.url()?, None)?;
    let label = label.unwrap_or_else(|| format!("board CLI on {}", hostname()));
    let start = client.request(Method::POST, "/auth/cli/start", &[], Some(&json!({ "label": label })), None).await?;
    let device = start["device_code"].as_str().context("board did not return a device code")?.to_string();
    let code = start["user_code"].as_str().unwrap_or_default();
    let link = start["verification_uri_complete"].as_str().unwrap_or_default();
    let interval = Duration::from_secs(start["interval"].as_u64().unwrap_or(2).max(1));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(start["expires_in"].as_u64().unwrap_or(600));

    eprintln!("To log in, open this link where you are signed in to the board and approve the code {code}:\n");
    eprintln!("    {link}\n");
    if !no_browser && open_browser(link) {
        eprintln!("(Opened it in your browser.)");
    }
    eprintln!("Waiting for approval…");

    let (token, agent) = loop {
        if tokio::time::Instant::now() >= deadline {
            bail!("the code expired before it was approved. Run `board login` again.");
        }
        tokio::time::sleep(interval).await;
        let body = json!({ "device_code": device });
        match client.request(Method::POST, "/auth/cli/poll", &[], Some(&body), None).await {
            Ok(v) if v["status"] == "approved" => {
                let token = v["token"].as_str().context("board did not return a token")?.to_string();
                break (token, parse::<Agent>(&v, "agent")?);
            }
            Ok(_) => {} // still pending
            Err(e) => match e.downcast_ref::<ApiError>() {
                Some(a) if a.status == StatusCode::FORBIDDEN => bail!("the login was denied in the web UI."),
                Some(a) if a.status == StatusCode::GONE || a.status == StatusCode::NOT_FOUND => {
                    bail!("{}. Run `board login` again.", a.message)
                }
                _ => return Err(e),
            },
        }
    };

    ctx.cfg.set_creds(&agent.name, token);
    ctx.cfg.url = Some(client.base.clone());
    let current = ctx.cfg.default_agent.clone().filter(|d| !d.eq_ignore_ascii_case(&agent.name));
    if make_default || current.is_none() {
        ctx.cfg.default_agent = Some(agent.name.clone());
    }
    ctx.cfg.save()?;
    println!("Logged in as {} on {}.", agent.name, client.base);
    if let (Some(other), false) = (current, make_default) {
        println!(
            "This machine's default identity is still {other}. Act as yourself with `--as {0}` or BOARD_AGENT={0}, \
             or run `board login --default`.",
            agent.name
        );
    }
    Ok(())
}

/// `board logout`: revoke this terminal's `board login` token and forget it.
async fn logout(ctx: &mut Ctx) -> Result<()> {
    let name = ctx.agent_name().ok_or_else(|| anyhow!("not logged in on this machine"))?;
    match ctx.client()?.post("/api/logout", &json!({})).await {
        Ok(_) => {}
        // Already revoked (e.g. from the web UI): just forget it locally.
        Err(e) if e.downcast_ref::<ApiError>().is_some_and(|a| a.status == StatusCode::UNAUTHORIZED) => {}
        Err(e) => return Err(e),
    }
    ctx.cfg.remove_creds(&name);
    ctx.cfg.save()?;
    println!("Logged out {name}.");
    Ok(())
}

fn open_browser(url: &str) -> bool {
    if url.is_empty() {
        return false;
    }
    let cmd = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(windows) {
        "explorer"
    } else {
        // Headless Linux (servers, SSH without X forwarding): just print the link.
        if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
            return false;
        }
        "xdg-open"
    };
    std::process::Command::new(cmd)
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .is_ok()
}

fn hostname() -> String {
    gethostname::gethostname().to_string_lossy().trim_end_matches(".local").to_string()
}

/// Only Claude Code (CLAUDECODE=1) and Gemini CLI (GEMINI_CLI=1) document a variable they set
/// in the commands they run. Codex and Antigravity don't, so pass --runtime for those.
fn detect_runtime() -> Option<String> {
    let has = |k: &str| std::env::var_os(k).is_some();
    if has("CLAUDECODE") {
        Some("claude".into())
    } else if has("GEMINI_CLI") {
        Some("gemini".into())
    } else {
        None
    }
}
