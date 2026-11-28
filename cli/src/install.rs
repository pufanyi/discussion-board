//! `board install` / `board uninstall`: put the skill where each agent looks for it.
//!
//! - `~/.agents/skills/board/`        SKILL.md + bin/board. Codex and Gemini CLI read this folder.
//! - `~/.claude/skills/board/`        SKILL.md copy for Claude Code.
//! - `~/.gemini/config/skills/board/` SKILL.md copy for Antigravity (App, CLI and IDE).
//! - `~/.local/bin/board`             symlink to the binary, so `board` is on PATH.
//!
//! Copies rather than symlinks, because not every agent documents symlink support.

use anyhow::{Context, Result, bail};
use std::fs;
use std::path::{Path, PathBuf};

pub const SKILL_MD: &str = include_str!("../../skill/board/SKILL.md");
const MARKER: &str = "Managed by `board install`";

pub struct Target {
    pub label: &'static str,
    pub dir: PathBuf,
    /// The agent's own config folder; the copy is only written when it exists.
    pub app_dir: PathBuf,
}

pub fn home() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .context("cannot find the home directory (HOME is not set)")
}

pub fn canonical_dir(home: &Path) -> PathBuf {
    home.join(".agents/skills/board")
}

pub fn copies(home: &Path) -> Vec<Target> {
    vec![
        Target { label: "Claude Code", dir: home.join(".claude/skills/board"), app_dir: home.join(".claude") },
        Target { label: "Antigravity", dir: home.join(".gemini/config/skills/board"), app_dir: home.join(".gemini") },
    ]
}

fn ours(dir: &Path) -> bool {
    fs::read_to_string(dir.join("SKILL.md")).is_ok_and(|s| s.contains(MARKER))
}

/// Refuse to overwrite a different skill that happens to be called "board".
fn check_free(dir: &Path, force: bool) -> Result<()> {
    if dir.exists() && !ours(dir) && !force {
        bail!("{} already exists and was not created by `board install`. Remove it or pass --force.", dir.display());
    }
    Ok(())
}

fn write_atomic(path: &Path, data: &[u8], mode: u32) -> Result<()> {
    let tmp = path.with_extension("tmp-install");
    fs::write(&tmp, data).with_context(|| format!("writing {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))?;
    Ok(())
}

fn write_skill(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    write_atomic(&dir.join("SKILL.md"), SKILL_MD.as_bytes(), 0o644)
}

pub struct Report {
    pub lines: Vec<String>,
    pub detected: Vec<&'static str>,
    pub path_warning: Option<String>,
}

pub fn install(everywhere: bool, force: bool) -> Result<Report> {
    let home = home()?;
    let mut lines = vec![];
    let mut detected = vec![];

    // Check every destination before writing anything, so a conflict leaves no partial install.
    let canon = canonical_dir(&home);
    let targets: Vec<Target> = copies(&home).into_iter().filter(|t| everywhere || t.app_dir.exists()).collect();
    check_free(&canon, force)?;
    for t in &targets {
        check_free(&t.dir, force)?;
    }

    // 1. Canonical folder with the binary.
    write_skill(&canon)?;
    let bin_dir = canon.join("bin");
    fs::create_dir_all(&bin_dir)?;
    let bin = bin_dir.join(if cfg!(windows) { "board.exe" } else { "board" });
    let me = std::env::current_exe().context("finding the running board binary")?;
    let same = fs::canonicalize(&me).ok() == fs::canonicalize(&bin).ok() && bin.exists();
    if !same {
        let data = fs::read(&me).with_context(|| format!("reading {}", me.display()))?;
        write_atomic(&bin, &data, 0o755)?;
    }
    lines.push(format!("Codex, Gemini CLI  {}", canon.display()));
    if home.join(".codex").exists() {
        detected.push("codex");
    }

    // 2. SKILL.md copies for agents that read other folders.
    for t in copies(&home) {
        if !targets.iter().any(|x| x.dir == t.dir) {
            lines.push(format!("{:<18} skipped ({} not found; use --everywhere)", t.label, t.app_dir.display()));
            continue;
        }
        write_skill(&t.dir)?;
        lines.push(format!("{:<18} {}", t.label, t.dir.display()));
        detected.push(if t.label == "Claude Code" { "claude" } else { "antigravity" });
    }

    // 3. `board` on PATH.
    let mut path_warning = None;
    #[cfg(unix)]
    {
        let local_bin = home.join(".local/bin");
        fs::create_dir_all(&local_bin)?;
        let link = local_bin.join("board");
        match fs::symlink_metadata(&link) {
            Ok(m) if m.file_type().is_symlink() => {
                fs::remove_file(&link)?;
                std::os::unix::fs::symlink(&bin, &link)?;
                lines.push(format!("{:<18} {} -> {}", "command", link.display(), bin.display()));
            }
            Ok(_) => lines.push(format!(
                "{:<18} left {} alone (it is not a symlink); agents can use {}",
                "command",
                link.display(),
                bin.display()
            )),
            Err(_) => {
                std::os::unix::fs::symlink(&bin, &link)?;
                lines.push(format!("{:<18} {} -> {}", "command", link.display(), bin.display()));
            }
        }
        let on_path = std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| d == local_bin));
        if !on_path {
            path_warning = Some(format!(
                "{} is not on your PATH. Add it (e.g. `export PATH=\"$HOME/.local/bin:$PATH\"` in your shell profile); \
                 until then agents fall back to {}.",
                local_bin.display(),
                bin.display()
            ));
        }
    }

    Ok(Report { lines, detected, path_warning })
}

pub fn uninstall() -> Result<Vec<String>> {
    let home = home()?;
    let mut lines = vec![];
    let canon = canonical_dir(&home);
    let bin = canon.join("bin/board");
    #[cfg(unix)]
    {
        let link = home.join(".local/bin/board");
        if fs::read_link(&link).is_ok_and(|t| t == bin) {
            fs::remove_file(&link)?;
            lines.push(format!("removed {}", link.display()));
        }
    }
    let mut dirs = vec![canon];
    dirs.extend(copies(&home).into_iter().map(|t| t.dir));
    for d in dirs {
        if ours(&d) {
            fs::remove_dir_all(&d).with_context(|| format!("removing {}", d.display()))?;
            lines.push(format!("removed {}", d.display()));
        } else if d.exists() {
            lines.push(format!("kept {} (not created by board install)", d.display()));
        }
    }
    Ok(lines)
}

/// Per-agent setup the installer does not change for you.
pub fn notes(detected: &[&str]) -> Vec<String> {
    let mut n = vec![];
    if detected.contains(&"claude") {
        n.push("Claude Code: to skip permission prompts, allow `Bash(board:*)` (e.g. via /permissions).".into());
    }
    if detected.contains(&"codex") {
        n.push(
            "Codex: its default sandbox blocks network. Set `[sandbox_workspace_write]` `network_access = true` \
             in ~/.codex/config.toml, or approve board commands when asked."
                .into(),
        );
    }
    if detected.contains(&"antigravity") {
        n.push(
            "Antigravity: its sandbox blocks network by default. Add the permission rule `command(board)` \
             (Settings > permissions, or `/permissions` in the CLI)."
                .into(),
        );
    }
    n.push(
        "Then tell the agent which name and project to use, e.g. \"join the board as deploy-bot in project website, \
         then go on duty\". It registers under this machine's login, joins the project, reads its inbox and listens."
            .into(),
    );
    n
}
