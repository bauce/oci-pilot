//! In-panel upgrades for panels that run the program directly (source / binary installs under
//! systemd), the counterpart of the Docker host helper in `install.sh`.
//!
//! 1. download `oci-pilot-linux-<arch>.tar.gz` + `SHA256SUMS` from the GitHub release and verify
//! 2. unpack next to the running program, check that `oci-pilot --version` reports the new version
//! 3. back up the data directory, keep the old program / web files as `*.prev`
//! 4. swap the files, arm a one-shot systemd timer that restores `*.prev` if the new version has
//!    not reported in after 150 s, and `systemctl restart` the panel's own unit
//! 5. the new process marks the run `upgraded` once it listens (see [`finalize`])
//!
//! State is shared with the panel through `data/updater/self.json`, in the same shape as the
//! Docker helper's `state.json`, so the UI and notifications treat both the same way.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::updater::{Release, VERSION};

static BUSY: AtomicBool = AtomicBool::new(false);
const GUARD_AFTER_SECS: u64 = 150;
const MAX_PACKAGE: u64 = 200 * 1024 * 1024;

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct SelfState {
    #[serde(default)]
    pub last_run: String,
    /// running | restarting | upgraded | up_to_date | rolled_back | failed
    #[serde(default)]
    pub last_result: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
}

pub fn state_path(data: &Path) -> PathBuf {
    data.join("updater").join("self.json")
}

pub fn read_state(data: &Path) -> Option<SelfState> {
    serde_json::from_str(&std::fs::read_to_string(state_path(data)).ok()?).ok()
}

fn write_state(data: &Path, st: &SelfState) {
    let p = state_path(data);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(st) {
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, s).is_ok() {
            let _ = std::fs::rename(tmp, p);
        }
    }
}

fn set(data: &Path, result: &str, message: impl Into<String>, from: &str, to: &str, new_run: bool) {
    let mut st = read_state(data).unwrap_or_default();
    if new_run || st.last_run.is_empty() {
        st.last_run = chrono::Utc::now().to_rfc3339();
    }
    st.last_result = result.into();
    st.message = message.into();
    st.from = from.into();
    st.to = to.into();
    write_state(data, &st);
}

/// Release package name for this CPU, e.g. `oci-pilot-linux-amd64.tar.gz`.
pub fn asset_name() -> Option<String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return None,
    };
    cfg!(target_os = "linux").then(|| format!("oci-pilot-linux-{}.tar.gz", arch))
}

/// The systemd service this process runs in (from /proc/self/cgroup), if any.
fn systemd_unit() -> Option<String> {
    std::env::var_os("INVOCATION_ID")?;
    let cg = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    cg.lines()
        .filter_map(|l| l.rsplit('/').next())
        .find(|s| s.ends_with(".service"))
        .map(str::to_string)
}

/// Where things live for this install.
pub struct Target {
    pub exe: PathBuf,
    pub dist: PathBuf,
    pub unit: String,
}

impl Target {
    fn prev_exe(&self) -> PathBuf {
        with_suffix(&self.exe, ".prev")
    }
    fn prev_dist(&self) -> PathBuf {
        with_suffix(&self.dist, ".prev")
    }
}

fn with_suffix(p: &Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

fn writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".oci-pilot-write-test-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

/// Ok when this panel can upgrade itself; Err(reason, shown in the UI) otherwise.
/// Worked out once: after a swap the running program's own path no longer resolves.
pub fn target() -> Result<Target> {
    static T: std::sync::OnceLock<std::result::Result<(PathBuf, PathBuf, String), String>> = std::sync::OnceLock::new();
    match T.get_or_init(|| detect().map(|t| (t.exe, t.dist, t.unit)).map_err(|e| format!("{:#}", e))) {
        Ok((exe, dist, unit)) => Ok(Target { exe: exe.clone(), dist: dist.clone(), unit: unit.clone() }),
        Err(e) => bail!("{}", e),
    }
}

fn detect() -> Result<Target> {
    if crate::updater::deploy() != "binary" {
        bail!("Docker 部署由宿主机升级助手负责");
    }
    asset_name().context("没有适用于这台机器（CPU 架构/系统）的预编译程序")?;
    let unit = systemd_unit().context("面板不是由 systemd 服务启动的，升级后无法自动重启")?;
    let exe = std::env::current_exe()?.canonicalize().context("找不到当前程序文件")?;
    let dist = std::env::current_dir()?.join("web").join("dist");
    let exe_dir = exe.parent().context("程序目录无效")?;
    if !writable(exe_dir) {
        bail!("没有写入程序目录 {} 的权限", exe_dir.display());
    }
    let web_dir = dist.parent().context("前端目录无效")?;
    if !web_dir.is_dir() || !writable(web_dir) {
        bail!("没有写入前端目录 {} 的权限", web_dir.display());
    }
    Ok(Target { exe, dist, unit })
}

/// Version of the kept previous program, if a rollback is possible.
pub fn prev_version() -> Option<String> {
    let t = target().ok()?;
    if !t.prev_exe().is_file() {
        return None;
    }
    program_version(&t.prev_exe())
}

fn program_version(exe: &Path) -> Option<String> {
    let out = Command::new(exe).arg("--version").output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    s.split_whitespace().nth(1).map(str::to_string)
}

pub fn busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}

/// Start an upgrade to `rel` in the background. Errors that can be seen up front are returned.
pub fn start(data: PathBuf, rel: Release) -> Result<()> {
    let t = target()?;
    let name = asset_name().unwrap_or_default();
    if !rel.assets.iter().any(|a| a.name == name) {
        bail!("v{} 的发布里还没有 {}（程序包通常在发布后几分钟内上传完成）", rel.version, name);
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        bail!("已经在升级了");
    }
    set(&data, "running", format!("正在下载 v{}…", rel.version), VERSION, &rel.version, true);
    tokio::spawn(async move {
        if let Err(e) = run(&data, &t, &rel).await {
            tracing::warn!("self-upgrade failed: {e:#}");
            set(&data, "failed", format!("升级到 v{} 失败：{:#}。面板没有改动，仍是 v{}", rel.version, e, VERSION), VERSION, &rel.version, false);
            BUSY.store(false, Ordering::SeqCst);
        }
        // On success the process is restarted by systemd; BUSY stays set until then.
    });
    Ok(())
}

async fn download(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    let r = client.get(url).send().await.with_context(|| format!("下载失败：{}", url))?;
    if !r.status().is_success() {
        bail!("下载 {} 返回 HTTP {}", url, r.status().as_u16());
    }
    if r.content_length().is_some_and(|n| n > MAX_PACKAGE) {
        bail!("程序包过大");
    }
    Ok(r.bytes().await?.to_vec())
}

async fn run(data: &Path, t: &Target, rel: &Release) -> Result<()> {
    let name = asset_name().unwrap_or_default();
    let url_of = |n: &str| rel.assets.iter().find(|a| a.name == n).map(|a| a.url.clone());
    let pkg_url = url_of(&name).context("发布里没有程序包")?;
    let sums_url = url_of("SHA256SUMS").context("发布里没有 SHA256SUMS 校验文件")?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .user_agent(format!("oci-pilot/{}", VERSION))
        .build()?;
    let pkg = download(&client, &pkg_url).await?;
    let sums = String::from_utf8(download(&client, &sums_url).await?).context("SHA256SUMS 格式不对")?;
    let want = sums
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some((it.next()?, it.next()?.trim_start_matches('*')))
        })
        .find(|(_, n)| *n == name)
        .map(|(h, _)| h.to_ascii_lowercase())
        .context("SHA256SUMS 里没有这个程序包")?;
    let got = hex::encode(Sha256::digest(&pkg));
    if got != want {
        bail!("程序包校验失败（SHA-256 不一致）");
    }
    set(data, "running", format!("已下载并校验 v{}，正在安装…", rel.version), VERSION, &rel.version, false);

    let exe_dir = t.exe.parent().context("程序目录无效")?.to_path_buf();
    let staging = exe_dir.join(".oci-pilot-upgrade");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)?;
    let res = install(data, t, rel, &pkg, &staging).await;
    let _ = std::fs::remove_dir_all(&staging);
    res
}

async fn install(data: &Path, t: &Target, rel: &Release, pkg: &[u8], staging: &Path) -> Result<()> {
    let tarball = staging.join("pkg.tar.gz");
    std::fs::write(&tarball, pkg)?;
    let st = Command::new("tar").arg("-xzf").arg(&tarball).arg("-C").arg(staging).status().context("找不到 tar 命令")?;
    if !st.success() {
        bail!("解压程序包失败");
    }
    let new_exe = staging.join("oci-pilot");
    let new_dist = staging.join("web").join("dist");
    if !new_exe.is_file() || !new_dist.join("index.html").is_file() {
        bail!("程序包内容不完整");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new_exe, std::fs::Permissions::from_mode(0o755))?;
    }
    match program_version(&new_exe) {
        Some(v) if v == rel.version => {}
        Some(v) => bail!("程序包版本是 v{}，不是 v{}", v, rel.version),
        None => bail!("新程序无法在这台机器上运行"),
    }

    crate::backup::run(data).context("升级前备份数据失败")?;

    // Swap. The running process keeps its (now renamed) file open, so this is safe.
    let prev_exe = t.prev_exe();
    let prev_dist = t.prev_dist();
    let _ = std::fs::remove_file(&prev_exe);
    let _ = std::fs::remove_dir_all(&prev_dist);
    let staged_exe = with_suffix(&t.exe, ".new");
    std::fs::copy(&new_exe, &staged_exe)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged_exe, std::fs::Permissions::from_mode(0o755))?;
    }
    std::fs::rename(&t.exe, &prev_exe).context("保留旧程序失败")?;
    if let Err(e) = std::fs::rename(&staged_exe, &t.exe) {
        let _ = std::fs::rename(&prev_exe, &t.exe);
        return Err(e).context("替换程序失败");
    }
    if t.dist.exists() {
        move_dir(&t.dist, &prev_dist).context("保留旧前端失败")?;
    }
    if let Err(e) = move_dir(&new_dist, &t.dist) {
        // Put everything back as it was.
        let _ = std::fs::rename(&prev_exe, &t.exe);
        let _ = move_dir(&prev_dist, &t.dist);
        return Err(e).context("替换前端失败");
    }

    set(data, "restarting", format!("正在重启到 v{}…", rel.version), VERSION, &rel.version, false);
    arm_guard(data, t);
    restart(&t.unit)
}

/// Rename, or copy + delete when the two paths are on different filesystems.
fn move_dir(from: &Path, to: &Path) -> Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_dir(from, to)?;
    std::fs::remove_dir_all(from)?;
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let dst = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &dst)?;
        } else {
            std::fs::copy(e.path(), dst)?;
        }
    }
    Ok(())
}

fn sh_quote(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', r"'\''"))
}

/// One-shot timer: if the new version has not marked the run `upgraded` by then, put the
/// previous program and web files back and restart.
fn arm_guard(data: &Path, t: &Target) {
    let script = data.join("updater").join("rollback-guard.sh");
    if std::fs::write(&script, guard_script(data, t)).is_err() {
        return;
    }
    let ok = Command::new("systemd-run")
        .arg(format!("--unit=oci-pilot-upgrade-guard-{}", chrono::Utc::now().timestamp()))
        .arg(format!("--on-active={}", GUARD_AFTER_SECS))
        .arg("/bin/sh")
        .arg(&script)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ok {
        tracing::warn!("could not arm the upgrade rollback guard (systemd-run)");
    }
}

fn guard_script(data: &Path, t: &Target) -> String {
    let state = state_path(data);
    format!(
        r#"#!/bin/sh
# Written by oci-pilot before a self-upgrade. Restores the previous version if the new one never came up.
grep -q '"last_result": *"restarting"' {state} || exit 0
[ -f {prev_exe} ] || exit 0
mv -f {prev_exe} {exe}
if [ -d {prev_dist} ]; then rm -rf {dist}; mv {prev_dist} {dist}; fi
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{{\n  "last_run": "%s",\n  "last_result": "rolled_back",\n  "message": "新版本 {secs} 秒内没有正常启动，已自动回退到 v{from}",\n  "from": "{from}",\n  "to": ""\n}}\n' "$now" > {state}
systemctl restart {unit}
"#,
        state = sh_quote(&state),
        prev_exe = sh_quote(&t.prev_exe()),
        exe = sh_quote(&t.exe),
        prev_dist = sh_quote(&t.prev_dist()),
        dist = sh_quote(&t.dist),
        secs = GUARD_AFTER_SECS,
        from = VERSION,
        unit = t.unit,
    )
}

fn restart(unit: &str) -> Result<()> {
    let st = Command::new("systemctl").arg("--no-block").arg("restart").arg(unit).status().context("找不到 systemctl")?;
    if !st.success() {
        bail!("systemctl restart {} 失败", unit);
    }
    Ok(())
}

/// Put the kept previous version back and restart (manual rollback from the panel).
pub fn rollback(data: &Path) -> Result<String> {
    let t = target()?;
    let prev = prev_version().context("没有可回退的旧版本")?;
    if BUSY.swap(true, Ordering::SeqCst) {
        bail!("正在升级，稍后再试");
    }
    let res = (|| -> Result<()> {
        let cur_exe = with_suffix(&t.exe, ".rollback");
        std::fs::rename(&t.exe, &cur_exe)?;
        if let Err(e) = std::fs::rename(t.prev_exe(), &t.exe) {
            let _ = std::fs::rename(&cur_exe, &t.exe);
            return Err(e.into());
        }
        let _ = std::fs::remove_file(&cur_exe);
        if t.prev_dist().is_dir() {
            let _ = std::fs::remove_dir_all(&t.dist);
            move_dir(&t.prev_dist(), &t.dist)?;
        }
        Ok(())
    })();
    if let Err(e) = res {
        BUSY.store(false, Ordering::SeqCst);
        return Err(e).context("回退失败");
    }
    set(data, "restarting", format!("正在回退到 v{}…", prev), VERSION, &prev, true);
    // Restart only after the HTTP reply has gone out.
    let unit = t.unit.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(800)).await;
        if let Err(e) = restart(&unit) {
            tracing::warn!("rollback restart failed: {e:#}");
        }
    });
    Ok(prev)
}

/// Called by a freshly started panel once it listens: close the pending run.
pub fn finalize(data: &Path) {
    let Some(st) = read_state(data) else { return };
    if st.last_result != "restarting" {
        return;
    }
    let (result, msg) = if st.to == VERSION {
        let msg = if st.to == st.from {
            format!("已重新安装 v{}", VERSION)
        } else if crate::updater::is_newer(&st.to, &st.from) {
            format!("已从 v{} 升级到 v{}", st.from, VERSION)
        } else {
            format!("已从 v{} 回退到 v{}", st.from, VERSION)
        };
        ("upgraded", msg)
    } else {
        ("failed", format!("没有切换到 v{}，当前仍是 v{}", st.to, VERSION))
    };
    let mut st = st;
    st.last_result = result.into();
    st.message = msg;
    write_state(data, &st);
}

/// Nightly auto-upgrade for binary installs: between 04:00 and 05:00 local time.
pub fn spawn_auto(data: PathBuf) {
    if target().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut tried: Option<String> = None;
        loop {
            tokio::time::sleep(Duration::from_secs(600)).await;
            if !crate::updater::auto_enabled(&data) || busy() {
                continue;
            }
            use chrono::Timelike;
            if chrono::Local::now().hour() != 4 {
                continue;
            }
            let Some(rel) = crate::updater::latest_newer() else { continue };
            if tried.as_deref() == Some(rel.version.as_str()) {
                continue;
            }
            tried = Some(rel.version.clone());
            tracing::info!("nightly auto-upgrade to v{}", rel.version);
            if let Err(e) = start(data.clone(), rel) {
                tracing::warn!("auto-upgrade not started: {e:#}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("oci-pilot-self-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("updater")).unwrap();
        d
    }

    #[test]
    fn finalize_marks_result() {
        let d = tmp("fin");
        set(&d, "restarting", "x", "0.0.1", VERSION, true);
        finalize(&d);
        let st = read_state(&d).unwrap();
        assert_eq!(st.last_result, "upgraded");
        assert!(st.message.contains(VERSION));

        set(&d, "restarting", "x", VERSION, "99.0.0", true);
        finalize(&d);
        assert_eq!(read_state(&d).unwrap().last_result, "failed");

        // Anything else is left alone.
        set(&d, "failed", "kept", VERSION, "99.0.0", true);
        finalize(&d);
        assert_eq!(read_state(&d).unwrap().message, "kept");
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// Runs the real guard script against fake files: restores *.prev only while "restarting".
    #[test]
    fn guard_script_restores_previous() {
        let d = tmp("guard");
        let t = Target { exe: d.join("bin it's/oci-pilot"), dist: d.join("web/dist"), unit: "oci-pilot-test-nonexistent.service".into() };
        std::fs::create_dir_all(t.exe.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&t.dist).unwrap();
        std::fs::create_dir_all(t.prev_dist()).unwrap();
        std::fs::write(&t.exe, "new").unwrap();
        std::fs::write(t.prev_exe(), "old").unwrap();
        std::fs::write(t.dist.join("index.html"), "new").unwrap();
        std::fs::write(t.prev_dist().join("index.html"), "old").unwrap();
        let script = d.join("guard.sh");
        std::fs::write(&script, guard_script(&d, &t)).unwrap();

        // New version came up: nothing happens.
        set(&d, "upgraded", "ok", "0.0.1", VERSION, true);
        assert!(Command::new("sh").arg(&script).status().unwrap().success());
        assert_eq!(std::fs::read_to_string(&t.exe).unwrap(), "new");

        // Still "restarting": roll back (systemctl restart of a missing unit just fails at the end).
        set(&d, "restarting", "x", VERSION, "99.0.0", true);
        let _ = Command::new("sh").arg(&script).status();
        assert_eq!(std::fs::read_to_string(&t.exe).unwrap(), "old");
        assert_eq!(std::fs::read_to_string(t.dist.join("index.html")).unwrap(), "old");
        assert!(!t.prev_exe().exists());
        let st = read_state(&d).unwrap();
        assert_eq!(st.last_result, "rolled_back");
        assert_eq!(st.from, VERSION);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
