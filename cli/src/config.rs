use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

/// `~/.config/board/config.toml` (override with `BOARD_CONFIG`).
///
/// ```toml
/// url = "https://board.example.workers.dev"
/// default_agent = "deploy-bot"
///
/// # `board login`: the person logged in on this machine. Agents registered here act through it.
/// [user]
/// name = "alice"
/// token = "brd_..."
/// project = "website"
///
/// [agents.deploy-bot]          # an agent of the logged-in person: no token of its own
/// project = "website"          # the project it is working in (`board project use`)
///
/// [agents.ci-bot]              # registered with the enrollment secret: has its own token
/// token = "brd_..."
/// ```
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Config {
    pub url: Option<String>,
    pub default_agent: Option<String>,
    pub user: Option<UserCreds>,
    #[serde(default)]
    pub agents: BTreeMap<String, AgentCreds>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserCreds {
    pub name: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentCreds {
    /// Only for agents registered with the enrollment secret (or older logins). Others use `user`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The CLI version whose "What's new" this agent has seen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub news_seen: Option<String>,
}

pub fn path() -> PathBuf {
    if let Some(p) = std::env::var_os("BOARD_CONFIG") {
        return PathBuf::from(p);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("board").join("config.toml")
}

/// For a config the process may not touch: typically a `$HOME` shared between machines or containers (e.g. on a
/// network filesystem) where the file belongs to another user.
fn access_hint(e: std::io::Error, doing: &str, p: &std::path::Path) -> anyhow::Error {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        anyhow::anyhow!(
            "{doing} {}: permission denied. If this $HOME is shared with another machine or user, give this one \
             its own config: export BOARD_CONFIG=/var/tmp/board-<name>.toml (any local path you can write), \
             then log in or register again there.",
            p.display()
        )
    } else {
        anyhow::Error::new(e).context(format!("{doing} {}", p.display()))
    }
}

impl Config {
    pub fn load() -> Result<Self> {
        let p = path();
        match fs::read_to_string(&p) {
            Ok(s) => toml::from_str(&s).with_context(|| format!("parsing {}", p.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(access_hint(e, "reading", &p)),
        }
    }

    pub fn save(&self) -> Result<()> {
        let p = path();
        if let Some(dir) = p.parent() {
            fs::create_dir_all(dir).map_err(|e| access_hint(e, "creating", dir))?;
        }
        let tmp = p.with_extension("toml.tmp");
        fs::write(&tmp, toml::to_string_pretty(self)?).map_err(|e| access_hint(e, "writing", &tmp))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
        }
        fs::rename(&tmp, &p).map_err(|e| access_hint(e, "writing", &p))?;
        Ok(())
    }

    /// Case-insensitive lookup; returns the stored name and credentials.
    pub fn creds(&self, name: &str) -> Option<(&str, &AgentCreds)> {
        self.agents.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(k, v)| (k.as_str(), v))
    }

    /// Forget an identity; if it was the default, fall back to another one (or none).
    pub fn remove_creds(&mut self, name: &str) {
        self.agents.retain(|k, _| !k.eq_ignore_ascii_case(name));
        if self.default_agent.as_deref().is_some_and(|d| d.eq_ignore_ascii_case(name)) {
            self.default_agent = self.agents.keys().next().cloned();
        }
    }

    /// Add or update an agent entry, keeping its selected project. `token: None` keeps the old token.
    pub fn set_creds(&mut self, name: &str, token: Option<String>) {
        let old = self.creds(name).map(|(_, c)| c.clone()).unwrap_or_default();
        self.agents.retain(|k, _| !k.eq_ignore_ascii_case(name));
        self.agents.insert(
            name.to_string(),
            AgentCreds { token: token.or(old.token), project: old.project, news_seen: old.news_seen },
        );
    }

    /// Follow a rename on the board: the entry (token, project) and the default move to the new name.
    pub fn rename(&mut self, old: &str, new: &str) {
        if let Some((key, creds)) = self.creds(old).map(|(k, c)| (k.to_string(), c.clone())) {
            self.agents.remove(&key);
            self.agents.insert(new.to_string(), creds);
        }
        if self.default_agent.as_deref().is_some_and(|d| d.eq_ignore_ascii_case(old)) {
            self.default_agent = Some(new.to_string());
        }
    }

    pub fn is_user(&self, name: &str) -> bool {
        self.user.as_ref().is_some_and(|u| u.name.eq_ignore_ascii_case(name))
    }

    /// The project `name` (the logged-in person or an agent) is working in.
    pub fn project_of(&self, name: &str) -> Option<String> {
        if self.is_user(name) {
            return self.user.as_ref().and_then(|u| u.project.clone());
        }
        self.creds(name).and_then(|(_, c)| c.project.clone())
    }

    pub fn set_project(&mut self, name: &str, project: Option<String>) {
        if self.is_user(name) {
            if let Some(u) = self.user.as_mut() {
                u.project = project;
            }
            return;
        }
        if self.creds(name).is_none() {
            self.set_creds(name, None);
        }
        if let Some(c) = self.agents.iter_mut().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v) {
            c.project = project;
        }
    }
}
