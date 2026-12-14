//! Version checks and in-panel upgrades.
//!
//! * The panel asks GitHub for the latest release every few hours and shows a banner (and sends
//!   one notification per new version) when it is newer than the running build.
//! * A Docker container cannot replace itself. `install.sh` therefore installs a small host-side
//!   helper (systemd units running `<dir>/oci-pilot.sh helper-run`). The panel and the helper
//!   talk through files in `data/updater/`:
//!     - `state.json`   written by the helper: that it exists, its last run and result
//!     - `config.json`  written by the panel: whether nightly auto-upgrade is on
//!     - `request`      created by the panel to ask for an upgrade now (systemd path unit)

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const REPO: &str = "xirichuyi/oci-pilot";
const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);
const MANUAL_CHECK_GAP: Duration = Duration::from_secs(30);

/// Commit the binary was built from (set by the Docker build), or "dev".
pub fn build() -> &'static str {
    option_env!("OCI_PILOT_BUILD").filter(|s| !s.is_empty()).unwrap_or("dev")
}

/// "docker" inside the official image, otherwise "binary".
pub fn deploy() -> &'static str {
    if std::env::var("OCI_PILOT_DEPLOY").map(|v| v == "docker").unwrap_or(false) {
        "docker"
    } else {
        "binary"
    }
}

fn checks_disabled() -> bool {
    std::env::var("OCI_PILOT_NO_UPDATE_CHECK").map(|v| !v.is_empty() && v != "0").unwrap_or(false)
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Release {
    pub version: String,
    pub tag: String,
    pub url: String,
    pub notes: String,
    pub published_at: String,
    /// Downloadable files (program packages for binary installs, SHA256SUMS).
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Asset {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub size: u64,
}

/// Persisted in data/update-check.json so a restart doesn't forget what was seen or notified.
#[derive(Clone, Serialize, Deserialize, Default)]
struct CheckState {
    latest: Option<Release>,
    checked_at: Option<String>,
    error: Option<String>,
    notified_version: Option<String>,
    /// last_run of the helper result that was already announced
    #[serde(default)]
    notified_run: Option<String>,
}

struct Mem {
    state: CheckState,
    last_attempt: Option<Instant>,
}

fn mem() -> &'static Mutex<Mem> {
    static M: OnceLock<Mutex<Mem>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(Mem { state: CheckState::default(), last_attempt: None }))
}

fn state_file(data: &Path) -> PathBuf {
    data.join("update-check.json")
}

fn load_state(data: &Path) {
    if let Some(st) = std::fs::read_to_string(state_file(data)).ok().and_then(|s| serde_json::from_str::<CheckState>(&s).ok()) {
        mem().lock().unwrap().state = st;
    }
}

fn save_state(data: &Path, st: &CheckState) {
    if let Ok(s) = serde_json::to_string_pretty(st) {
        let tmp = state_file(data).with_extension("json.tmp");
        if std::fs::write(&tmp, s).is_ok() {
            let _ = std::fs::rename(tmp, state_file(data));
        }
    }
}

/// "v1.2.3" / "1.2.3-rc1" -> (1, 2, 3). Pre-release suffixes are ignored (releases/latest never
/// returns pre-releases anyway).
pub fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let v = v.trim().trim_start_matches(['v', 'V']);
    let core = v.split(['-', '+']).next()?;
    let mut it = core.split('.').map(|p| p.parse::<u64>());
    let major = it.next()?.ok()?;
    let minor = it.next().unwrap_or(Ok(0)).ok()?;
    let patch = it.next().unwrap_or(Ok(0)).ok()?;
    Some((major, minor, patch))
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

async fn fetch_latest() -> Result<Release> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("oci-pilot/{}", VERSION))
        .build()?;
    let r = client
        .get(format!("https://api.github.com/repos/{}/releases/latest", REPO))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("无法连接 GitHub")?;
    let status = r.status();
    if status.as_u16() == 404 {
        bail!("还没有发布任何版本");
    }
    if !status.is_success() {
        bail!("GitHub 返回 HTTP {}", status.as_u16());
    }
    let v: Value = r.json().await?;
    let tag = v["tag_name"].as_str().unwrap_or_default().to_string();
    if parse_version(&tag).is_none() {
        bail!("无法识别的版本号：{}", tag);
    }
    let notes: String = v["body"].as_str().unwrap_or_default().chars().take(6000).collect();
    Ok(Release {
        version: tag.trim_start_matches(['v', 'V']).to_string(),
        tag,
        url: v["html_url"].as_str().unwrap_or_default().to_string(),
        notes,
        published_at: v["published_at"].as_str().unwrap_or_default().to_string(),
        assets: v["assets"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|x| Asset {
                        name: x["name"].as_str().unwrap_or_default().to_string(),
                        url: x["browser_download_url"].as_str().unwrap_or_default().to_string(),
                        size: x["size"].as_u64().unwrap_or(0),
                    })
                    .collect()
            })
            .unwrap_or_default(),
    })
}

/// Check GitHub now. Returns the release that is newer than the running build and has not been
/// notified yet (the caller sends the notification).
pub async fn check_now(data: &Path) -> Option<Release> {
    mem().lock().unwrap().last_attempt = Some(Instant::now());
    let res = fetch_latest().await;
    let mut m = mem().lock().unwrap();
    let st = &mut m.state;
    st.checked_at = Some(chrono::Utc::now().to_rfc3339());
    let mut fresh = None;
    match res {
        Ok(rel) => {
            st.error = None;
            if is_newer(&rel.version, VERSION) && st.notified_version.as_deref() != Some(rel.version.as_str()) {
                st.notified_version = Some(rel.version.clone());
                fresh = Some(rel.clone());
            }
            st.latest = Some(rel);
        }
        Err(e) => {
            tracing::debug!("update check failed: {e:#}");
            st.error = Some(format!("{e:#}"));
        }
    }
    let snapshot = st.clone();
    drop(m);
    save_state(data, &snapshot);
    fresh
}

/// Manual "check now" from the panel, limited to one GitHub call per 30 seconds.
pub async fn check_manual(data: &Path) -> Result<()> {
    let recent = mem().lock().unwrap().last_attempt.is_some_and(|t| t.elapsed() < MANUAL_CHECK_GAP);
    if recent {
        return Ok(());
    }
    check_now(data).await;
    Ok(())
}

/// The latest known release when it is newer than the running build.
pub fn latest_newer() -> Option<Release> {
    mem().lock().unwrap().state.latest.clone().filter(|r| is_newer(&r.version, VERSION))
}

pub fn auto_enabled(data: &Path) -> bool {
    helper_config(data).auto
}

// ---------- host helper (docker installs) / self-upgrade (binary installs) ----------

fn helper_dir(data: &Path) -> PathBuf {
    data.join("updater")
}

#[derive(Deserialize, Default)]
struct HelperState {
    #[serde(default)]
    helper_version: u32,
    #[serde(default)]
    installed_at: String,
    #[serde(default)]
    last_run: String,
    #[serde(default)]
    last_result: String,
    #[serde(default)]
    message: String,
}

#[derive(Serialize, Deserialize, Default)]
struct HelperConfig {
    #[serde(default)]
    auto: bool,
}

/// Docker: the host helper's state.json. Binary: our own self.json (same fields).
fn helper_state(data: &Path) -> Option<HelperState> {
    let file = if deploy() == "docker" { helper_dir(data).join("state.json") } else { crate::selfupdate::state_path(data) };
    let s = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&s).ok()
}

fn helper_config(data: &Path) -> HelperConfig {
    std::fs::read_to_string(helper_dir(data).join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn helper_installed(data: &Path) -> bool {
    if deploy() == "docker" {
        helper_state(data).is_some()
    } else {
        crate::selfupdate::target().is_ok()
    }
}

pub fn request_upgrade(data: &Path) -> Result<()> {
    if deploy() == "binary" {
        let rel = mem().lock().unwrap().state.latest.clone().context("还没有检查到可用的版本，先点「检查更新」")?;
        return crate::selfupdate::start(data.to_path_buf(), rel);
    }
    if !helper_installed(data) {
        bail!("没有安装升级助手：在服务器上运行一次安装脚本的 upgrade 命令即可装上");
    }
    let dir = helper_dir(data);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("request"), chrono::Utc::now().to_rfc3339())?;
    Ok(())
}

pub fn set_auto(data: &Path, auto: bool) -> Result<()> {
    if deploy() == "binary" {
        if let Err(e) = crate::selfupdate::target() {
            bail!("无法开启自动升级：{:#}", e);
        }
    } else if !helper_installed(data) {
        bail!("没有安装升级助手，无法开启自动升级");
    }
    let dir = helper_dir(data);
    std::fs::create_dir_all(&dir)?;
    let tmp = dir.join("config.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&HelperConfig { auto })?)?;
    std::fs::rename(tmp, dir.join("config.json"))?;
    Ok(())
}

/// Everything the panel shows in the update banner and the settings section.
pub fn info(data: &Path) -> Value {
    let st = mem().lock().unwrap().state.clone();
    let latest = st.latest.clone();
    let update_available = latest.as_ref().map(|r| is_newer(&r.version, VERSION)).unwrap_or(false);
    let docker = deploy() == "docker";
    // Binary installs: the panel is its own helper when it can replace itself.
    let self_target = if docker { None } else { Some(crate::selfupdate::target()) };
    let self_ok = matches!(self_target, Some(Ok(_)));
    let helper = if docker {
        helper_state(data)
    } else if self_ok {
        Some(helper_state(data).unwrap_or_else(|| HelperState { last_result: "installed".into(), ..Default::default() }))
    } else {
        None
    };
    let helper_json = helper.map(|h| {
        let mut v = json!({
            "kind": if docker { "docker" } else { "self" },
            "helper_version": h.helper_version,
            "installed_at": h.installed_at,
            "last_run": h.last_run,
            "last_result": h.last_result,
            "message": h.message,
            "auto": helper_config(data).auto,
            "pending": if docker { helper_dir(data).join("request").exists() } else { crate::selfupdate::busy() },
        });
        if !docker {
            v["prev_version"] = json!(crate::selfupdate::prev_version());
            v["package"] = json!(crate::selfupdate::asset_name());
            v["package_ready"] = json!(latest
                .as_ref()
                .is_some_and(|r| r.assets.iter().any(|a| Some(&a.name) == crate::selfupdate::asset_name().as_ref())));
        }
        v
    });
    let self_unsupported = match self_target {
        Some(Err(e)) => Some(format!("{:#}", e)),
        _ => None,
    };
    json!({
        "current": VERSION,
        "build": build(),
        "deploy": deploy(),
        "repo": REPO,
        "checks_disabled": checks_disabled(),
        "latest": latest,
        "update_available": update_available,
        "checked_at": st.checked_at,
        "check_error": st.error,
        "helper": helper_json,
        "self_unsupported": self_unsupported,
        "releases_url": format!("https://github.com/{}/releases", REPO),
    })
}

/// The helper's last finished upgrade, if it has not been announced yet: (title, body).
fn unannounced_upgrade(data: &Path) -> Option<(String, String)> {
    let h = helper_state(data)?;
    let title = match h.last_result.as_str() {
        "upgraded" => "面板已升级 ✅",
        "rolled_back" => "面板升级失败，已回滚 ⚠️",
        "failed" => "面板升级失败 ❌",
        _ => return None,
    };
    let mut m = mem().lock().unwrap();
    if m.state.notified_run.as_deref() == Some(h.last_run.as_str()) {
        return None;
    }
    m.state.notified_run = Some(h.last_run.clone());
    let snapshot = m.state.clone();
    drop(m);
    save_state(data, &snapshot);
    Some((title.to_string(), format!("{}\n当前版本 v{}", h.message, VERSION)))
}

/// Background work: announce a finished upgrade, then check GitHub a minute after start and
/// every six hours. `notify(title, body)` sends through the configured channels.
pub fn spawn(data: PathBuf, notify: impl Fn(String, String) + Send + 'static) {
    load_state(&data);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        if let Some((title, body)) = unannounced_upgrade(&data) {
            notify(title, body);
        }
        if checks_disabled() {
            return;
        }
        tokio::time::sleep(Duration::from_secs(40)).await;
        loop {
            if let Some(rel) = check_now(&data).await {
                notify(
                    "发现新版本 🆕".to_string(),
                    format!(
                        "OCI Pilot v{} 已发布（当前 v{}）。\n打开面板「系统设置 → 版本与更新」查看更新内容并升级。\n{}",
                        rel.version, VERSION, rel.url
                    ),
                );
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v0.2.0"), Some((0, 2, 0)));
        assert_eq!(parse_version("1.10"), Some((1, 10, 0)));
        assert_eq!(parse_version("2.0.1-rc1"), Some((2, 0, 1)));
        assert_eq!(parse_version("latest"), None);
        assert!(is_newer("v0.10.0", "0.9.9"));
        assert!(is_newer("0.1.1", "0.1.0"));
        assert!(!is_newer("v0.1.0", "0.1.0"));
        assert!(!is_newer("0.0.9", "0.1.0"));
        assert!(!is_newer("garbage", "0.1.0"));
    }

    #[test]
    fn helper_files() {
        let d = std::env::temp_dir().join(format!("oci-pilot-upd-{}", std::process::id()));
        std::fs::create_dir_all(d.join("updater")).unwrap();
        // Not in docker: never claims a helper even if the files exist.
        std::fs::write(d.join("updater/state.json"), r#"{"helper_version":1}"#).unwrap();
        if deploy() != "docker" {
            assert!(!helper_installed(&d));
            assert!(request_upgrade(&d).is_err());
        }
        std::fs::remove_dir_all(&d).unwrap();
    }
}
