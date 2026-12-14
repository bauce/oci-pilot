use crate::config::{AccountConfig, NotifyConfig};
use crate::notify;
use crate::oci::{OciClient, compute, identity, network};
use anyhow::{Context, Result};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{Duration, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;
use tokio::task::JoinHandle;
use uuid::Uuid;

/// One shape/size combination to try.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GrabSpec {
    pub shape: String,
    pub ocpus: f64,
    pub memory_in_gbs: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrabRequest {
    pub account_id: String,
    #[serde(default = "default_display_name")]
    pub display_name: String,
    #[serde(default = "default_shape")]
    pub shape: String,
    #[serde(default = "default_ocpus")]
    pub ocpus: f64,
    #[serde(default = "default_memory")]
    pub memory_in_gbs: f64,
    #[serde(default = "default_disk")]
    pub boot_volume_gb: i64,
    #[serde(default = "default_interval")]
    pub interval_sec: u64,
    /// Random extra delay 0..jitter_sec added to every wait.
    #[serde(default = "default_jitter")]
    pub jitter_sec: u64,
    #[serde(default)]
    pub os_filter: Option<String>,
    #[serde(default)]
    pub image_id: Option<String>,
    #[serde(default)]
    pub subnet_id: Option<String>,
    #[serde(default)]
    pub ssh_public_key: Option<String>,
    #[serde(default)]
    pub cloud_init_script: Option<String>,
    /// Region to grab in (defaults to the account's region).
    #[serde(default)]
    pub region: Option<String>,
    /// Only these ADs (full names); empty = all ADs in the region.
    #[serde(default)]
    pub availability_domains: Vec<String>,
    /// Smaller/alternative specs tried after the primary one in each round.
    #[serde(default)]
    pub fallback: Vec<GrabSpec>,
    /// Post-success automation: open all ports on default security lists.
    #[serde(default)]
    pub post_open_ports: bool,
    /// Post-success automation: enable IPv6 on the newly created instance.
    #[serde(default)]
    pub post_enable_ipv6: bool,
    /// launch = create the requested spec directly; resize = 升降配抢机:
    /// take a (small) instance and keep resizing it to the target spec.
    #[serde(default)]
    pub mode: GrabMode,
    /// Resize mode: the instance to resize. Empty = first launch a seed instance
    /// with shape/ocpus/memory_in_gbs (+fallback), then resize that one.
    #[serde(default)]
    pub resize_instance_id: Option<String>,
    /// Resize mode: the spec to reach.
    #[serde(default)]
    pub target_ocpus: Option<f64>,
    #[serde(default)]
    pub target_memory_in_gbs: Option<f64>,
    /// Resize mode: climb one OCPU at a time (keeping every step reached)
    /// instead of jumping straight to the target.
    #[serde(default)]
    pub resize_step: bool,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GrabMode {
    #[default]
    Launch,
    Resize,
}

impl GrabRequest {
    fn target(&self) -> Option<(f64, f64)> {
        match self.mode {
            GrabMode::Launch => None,
            GrabMode::Resize => Some((self.target_ocpus.unwrap_or(4.0), self.target_memory_in_gbs.unwrap_or(24.0))),
        }
    }
    fn existing_instance(&self) -> Option<&str> {
        self.resize_instance_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }
}

fn default_display_name() -> String {
    "oci-pilot-arm".to_string()
}
fn default_shape() -> String {
    "VM.Standard.A1.Flex".to_string()
}
fn default_ocpus() -> f64 {
    2.0
}
fn default_memory() -> f64 {
    12.0
}
fn default_disk() -> i64 {
    50
}
fn default_interval() -> u64 {
    40
}
fn default_jitter() -> u64 {
    10
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrabJobView {
    pub id: String,
    pub account_id: String,
    pub account_name: String,
    pub region: String,
    pub display_name: String,
    pub shape: String,
    pub ocpus: f64,
    pub memory_in_gbs: f64,
    pub boot_volume_gb: i64,
    pub interval_sec: u64,
    pub status: String, // "RUNNING" | "SUCCEEDED" | "STOPPED" | "FAILED"
    pub attempts: u64,
    pub started_at: String,
    #[serde(default)]
    pub next_retry_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    pub created_instance_id: Option<String>,
    pub public_ip: Option<String>,
    pub logs: Vec<String>,
    /// Full original request, used to resume after restart / re-run.
    #[serde(default)]
    pub request: Option<GrabRequest>,
    #[serde(default)]
    pub fallback_count: usize,
    #[serde(default)]
    pub rate_limited_count: u64,
    #[serde(default)]
    pub mode: GrabMode,
    /// Resize mode: "launch" while the seed instance is being grabbed, then "resize".
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub target_ocpus: Option<f64>,
    #[serde(default)]
    pub target_memory_in_gbs: Option<f64>,
}

struct GrabJobState {
    view: GrabJobView,
    logs: VecDeque<String>,
    handle: Option<JoinHandle<()>>,
}

impl GrabJobState {
    fn push_log(&mut self, msg: String) {
        let line = format!("[{}] {}", Utc::now().format("%H:%M:%S"), msg);
        if self.logs.len() >= 150 {
            self.logs.pop_front();
        }
        self.logs.push_back(line);
        self.view.logs = self.logs.iter().cloned().collect();
    }
}

#[derive(Clone)]
pub struct GrabberManager {
    jobs: Arc<RwLock<HashMap<String, GrabJobState>>>,
    store_path: PathBuf,
}

impl Default for GrabberManager {
    fn default() -> Self {
        let store_path = crate::crypto::data_dir().join("jobs.json");
        let mut map = HashMap::new();
        if let Ok(raw) = fs::read_to_string(&store_path)
            && let Ok(saved) = serde_json::from_str::<Vec<GrabJobView>>(&raw) {
                for mut v in saved {
                    if v.status == "RUNNING" && v.request.is_none() {
                        v.status = "STOPPED".to_string();
                        v.next_retry_at = None;
                        v.logs.push("[恢复] 旧版本任务缺少参数，无法自动续抢，请重新创建".to_string());
                    }
                    let logs = VecDeque::from(v.logs.clone());
                    map.insert(v.id.clone(), GrabJobState { view: v, logs, handle: None });
                }
            }
        Self { jobs: Arc::new(RwLock::new(map)), store_path }
    }
}

/// Everything resolved once before the retry loop starts.
struct Prepared {
    client: OciClient,
    ads: Vec<String>,
    subnet_id: String,
    specs: Vec<(GrabSpec, String)>, // spec + image id for its architecture
    ssh_key: String,
    /// Set when resizing an existing instance (its display name).
    existing_name: Option<String>,
}

/// Current state of one instance, as the resize phase needs it.
struct InstSnap {
    state: String,
    shape: String,
    display_name: String,
    ocpus: f64,
    memory_in_gbs: f64,
}

async fn get_instance(client: &OciClient, inst_id: &str) -> Result<InstSnap> {
    let v = client.get(&client.iaas_host(), &format!("/20160918/instances/{}", inst_id)).await?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let cfg = |k: &str| v.get("shapeConfig").and_then(|c| c.get(k)).and_then(|x| x.as_f64()).unwrap_or(0.0);
    Ok(InstSnap {
        state: s("lifecycleState"),
        shape: s("shape"),
        display_name: s("displayName"),
        ocpus: cfg("ocpus"),
        memory_in_gbs: cfg("memoryInGBs"),
    })
}

fn same(a: f64, b: f64) -> bool {
    (a - b).abs() < 0.01
}

/// Next spec on the way from `cur` to `target`: the target itself, or (step mode,
/// going up) one more OCPU with memory in the target's GB-per-OCPU ratio.
fn next_step(cur: (f64, f64), target: (f64, f64), step: bool) -> (f64, f64) {
    if !step || target.0 <= cur.0 + 1.0 {
        return target;
    }
    let c = (cur.0.floor() + 1.0).min(target.0);
    let ratio = if target.0 > 0.0 { target.1 / target.0 } else { 6.0 };
    let m = (c * ratio).round().max(cur.1).min(target.1);
    (c, m)
}

fn validate(req: &GrabRequest) -> Result<()> {
    if let Some((c, m)) = req.target() {
        anyhow::ensure!(c >= 1.0 && m >= 1.0, "升降配抢机需要填写目标 OCPU 和内存");
        if req.existing_instance().is_none() {
            anyhow::ensure!(req.shape.contains("Flex"), "升降配抢机只支持 Flex 规格（如 VM.Standard.A1.Flex）");
            anyhow::ensure!(
                !(same(req.ocpus, c) && same(req.memory_in_gbs, m)),
                "先抢的小规格和目标规格相同，直接用普通抢机即可"
            );
        }
    }
    Ok(())
}

async fn prepare(account: &AccountConfig, req: &GrabRequest) -> Result<Prepared> {
    validate(req)?;
    let region = req.region.clone().filter(|r| !r.trim().is_empty()).unwrap_or_else(|| account.region.clone());
    let client = OciClient::new(account.clone())?.with_region(&region);

    // Resizing an instance that already exists: nothing to launch, just check it.
    if let Some(inst_id) = req.existing_instance() {
        let inst = get_instance(&client, inst_id).await.context("读取要升配的实例失败（区域选对了吗？）")?;
        anyhow::ensure!(inst.shape.contains("Flex"), "实例规格 {} 不是 Flex，无法调整 OCPU/内存", inst.shape);
        anyhow::ensure!(!matches!(inst.state.as_str(), "TERMINATED" | "TERMINATING"), "实例已终止");
        return Ok(Prepared {
            client,
            ads: vec![],
            subnet_id: String::new(),
            specs: vec![(GrabSpec { shape: inst.shape, ocpus: inst.ocpus, memory_in_gbs: inst.memory_in_gbs }, String::new())],
            ssh_key: String::new(),
            existing_name: Some(inst.display_name),
        });
    }

    let mut ads = identity::list_availability_domains(&client).await.context("获取可用域失败")?;
    if !req.availability_domains.is_empty() {
        ads.retain(|a| req.availability_domains.iter().any(|w| a == w || a.ends_with(w.as_str())));
    }
    anyhow::ensure!(!ads.is_empty(), "没有可用的可用域");

    let subnet_id = match req.subnet_id.clone().filter(|s| !s.trim().is_empty()) {
        Some(s) => s,
        None => {
            network::list_subnets(&client)
                .await?
                .into_iter()
                .find(|s| !s.prohibit_public_ip)
                .context("该区域没有公有子网，请先在「安全列表」页初始化网络")?
                .id
        }
    };

    let mut all = vec![GrabSpec { shape: req.shape.clone(), ocpus: req.ocpus, memory_in_gbs: req.memory_in_gbs }];
    for f in &req.fallback {
        if !all.contains(f) {
            all.push(f.clone());
        }
    }
    let os = req.os_filter.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or("Canonical Ubuntu").to_string();
    let mut image_by_shape: HashMap<String, String> = HashMap::new();
    let mut specs = Vec::new();
    for spec in all {
        let image = match (&req.image_id, spec.shape == req.shape) {
            (Some(i), true) if !i.trim().is_empty() => i.clone(),
            _ => {
                if let Some(i) = image_by_shape.get(&spec.shape) {
                    i.clone()
                } else {
                    let imgs = compute::list_images(&client, &spec.shape, Some(&os)).await?;
                    let id = imgs
                        .iter()
                        .find(|i| !i.display_name.contains("Minimal"))
                        .or_else(|| imgs.first())
                        .with_context(|| format!("找不到适用于 {} 的 {} 镜像", spec.shape, os))?
                        .id
                        .clone();
                    image_by_shape.insert(spec.shape.clone(), id.clone());
                    id
                }
            }
        };
        specs.push((spec, image));
    }

    let ssh_key = req
        .ssh_public_key
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| account.default_ssh_pub_key.clone())
        .unwrap_or_default();

    Ok(Prepared { client, ads, subnet_id, specs, ssh_key, existing_name: None })
}

fn is_capacity_error(status: u16, msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    status == 500 && m.contains("capacity") || m.contains("out of host capacity") || m.contains("out of capacity")
}

impl GrabberManager {
    async fn persist(&self) {
        let views: Vec<GrabJobView> = {
            let g = self.jobs.read().await;
            g.values().map(|s| s.view.clone()).collect()
        };
        if let Some(parent) = self.store_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&views) {
            let tmp = self.store_path.with_extension("json.tmp");
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, &self.store_path);
            }
        }
    }

    pub async fn list_jobs(&self) -> Vec<GrabJobView> {
        let guard = self.jobs.read().await;
        let mut list: Vec<GrabJobView> = guard.values().map(|j| j.view.clone()).collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        list
    }

    pub async fn job_request(&self, job_id: &str) -> Option<GrabRequest> {
        self.jobs.read().await.get(job_id).and_then(|j| j.view.request.clone())
    }

    pub async fn stop_job(&self, job_id: &str) -> Result<()> {
        {
            let mut guard = self.jobs.write().await;
            let job = guard.get_mut(job_id).context("Grab job not found")?;
            if let Some(h) = job.handle.take() {
                h.abort();
            }
            if job.view.status == "RUNNING" {
                job.view.status = "STOPPED".to_string();
                job.view.next_retry_at = None;
                job.push_log("任务已手动停止".to_string());
            }
        }
        self.persist().await;
        Ok(())
    }

    pub async fn delete_job(&self, job_id: &str) -> Result<()> {
        {
            let mut guard = self.jobs.write().await;
            if let Some(mut job) = guard.remove(job_id)
                && let Some(h) = job.handle.take() {
                    h.abort();
                }
        }
        self.persist().await;
        Ok(())
    }

    /// Continue RUNNING jobs after a process restart (keeps id, attempts and logs).
    pub async fn resume_jobs(&self, accounts: &[AccountConfig], notify_cfg: &NotifyConfig) {
        let todo: Vec<(String, GrabRequest)> = self
            .jobs
            .read()
            .await
            .values()
            .filter(|j| j.view.status == "RUNNING")
            .filter_map(|j| j.view.request.clone().map(|r| (j.view.id.clone(), r)))
            .collect();
        for (id, req) in todo {
            let Some(acc) = accounts.iter().find(|a| a.id == req.account_id).cloned() else {
                if let Some(j) = self.jobs.write().await.get_mut(&id) {
                    j.view.status = "FAILED".into();
                    j.push_log("账号已删除，无法续抢".into());
                }
                continue;
            };
            match prepare(&acc, &req).await {
                Ok(p) => {
                    if let Some(j) = self.jobs.write().await.get_mut(&id) {
                        j.push_log("[恢复] 服务重启，自动断点续抢".into());
                    }
                    self.spawn_loop(id, acc, notify_cfg.clone(), req, p).await;
                }
                Err(e) => {
                    if let Some(j) = self.jobs.write().await.get_mut(&id) {
                        j.view.status = "FAILED".into();
                        j.push_log(format!("[恢复] 续抢准备失败：{:#}", e));
                    }
                }
            }
        }
        self.persist().await;
    }

    pub async fn start_job(&self, account: AccountConfig, notify_cfg: NotifyConfig, req: GrabRequest) -> Result<GrabJobView> {
        let p = prepare(&account, &req).await?;
        let job_id = Uuid::new_v4().to_string();
        let target = req.target();
        let existing = req.existing_instance().map(str::to_string);
        let (cur, _) = &p.specs[0];
        let view = GrabJobView {
            id: job_id.clone(),
            account_id: account.id.clone(),
            account_name: account.label(),
            region: p.client.region.clone(),
            display_name: p.existing_name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| req.display_name.clone()),
            shape: cur.shape.clone(),
            ocpus: cur.ocpus,
            memory_in_gbs: cur.memory_in_gbs,
            boot_volume_gb: req.boot_volume_gb,
            interval_sec: req.interval_sec.max(10),
            status: "RUNNING".to_string(),
            attempts: 0,
            started_at: Utc::now().to_rfc3339(),
            next_retry_at: None,
            last_error: None,
            created_instance_id: existing.clone(),
            public_ip: None,
            logs: vec![],
            request: Some(req.clone()),
            fallback_count: p.specs.len() - 1,
            rate_limited_count: 0,
            mode: req.mode,
            phase: target.map(|_| if existing.is_some() { "resize" } else { "launch" }.to_string()),
            target_ocpus: target.map(|t| t.0),
            target_memory_in_gbs: target.map(|t| t.1),
        };
        let mut state = GrabJobState { view: view.clone(), logs: VecDeque::new(), handle: None };
        let step_note = if req.resize_step { "（逐级升配）" } else { "" };
        match (target, &existing) {
            (Some((tc, tm)), Some(_)) => {
                state.push_log(format!(
                    "启动升降配抢机：实例当前 {}C/{}G → 目标 {}C/{}G{} | 间隔 {}s + 抖动 0~{}s",
                    cur.ocpus,
                    cur.memory_in_gbs,
                    tc,
                    tm,
                    step_note,
                    req.interval_sec.max(10),
                    req.jitter_sec
                ));
            }
            _ => {
                state.push_log(format!(
                    "启动抢机：{} 个规格 × {} 个可用域 | 间隔 {}s + 抖动 0~{}s",
                    p.specs.len(),
                    p.ads.len(),
                    req.interval_sec.max(10),
                    req.jitter_sec
                ));
                for (i, (s, _)) in p.specs.iter().enumerate() {
                    state.push_log(format!("  规格{} {} {}C/{}G", if i == 0 { "（首选）".to_string() } else { format!("（备选 {}）", i) }, s.shape, s.ocpus, s.memory_in_gbs));
                }
                if let Some((tc, tm)) = target {
                    state.push_log(format!("  升降配模式：抢到小规格后自动升配到 {}C/{}G{}", tc, tm, step_note));
                }
            }
        }
        let initial = state.view.clone();
        self.jobs.write().await.insert(job_id.clone(), state);
        self.spawn_loop(job_id, account, notify_cfg, req, p).await;
        self.persist().await;
        Ok(initial)
    }

    async fn with_job(&self, id: &str, f: impl FnOnce(&mut GrabJobState)) {
        if let Some(j) = self.jobs.write().await.get_mut(id) {
            f(j);
        }
    }

    async fn log(&self, id: &str, line: String) {
        self.with_job(id, |j| j.push_log(line)).await;
    }

    async fn fail(&self, id: &str, line: String) {
        self.with_job(id, |j| {
            j.view.status = "FAILED".to_string();
            j.view.next_retry_at = None;
            j.push_log(line);
        })
        .await;
        self.persist().await;
    }

    /// Record a failed attempt and return how long to wait before the next one.
    #[allow(clippy::too_many_arguments)]
    async fn note_retry(&self, id: &str, attempt: u64, tag: &str, status: u16, msg: &str, base_wait: u64, jitter: u64, backoff_level: &mut u32) -> u64 {
        let wait = if status == 429 {
            *backoff_level = (*backoff_level + 1).min(4);
            60 * (1u64 << *backoff_level) // 120,240,480,960
        } else {
            *backoff_level = 0;
            base_wait
        };
        let wait = wait + rand::rng().random_range(0..=jitter);
        self.with_job(id, |j| {
            j.view.attempts = attempt;
            if status == 429 {
                j.view.rate_limited_count += 1;
            }
            j.view.last_error = Some(format!("HTTP {}: {}", status, msg));
            j.view.next_retry_at = Some((Utc::now() + Duration::seconds(wait as i64)).to_rfc3339());
            let note = if status == 429 { format!("，限流退避 {}s", wait) } else { String::new() };
            j.push_log(format!("#{} [{}] HTTP {}: {}{}", attempt, tag, status, msg, note));
        })
        .await;
        if attempt.is_multiple_of(5) {
            self.persist().await;
        }
        wait
    }

    async fn note_net_error(&self, id: &str, attempt: u64, tag: &str, err: &anyhow::Error, wait: u64) {
        self.with_job(id, |j| {
            j.view.attempts = attempt;
            j.view.last_error = Some(format!("网络异常: {}", err));
            j.view.next_retry_at = Some((Utc::now() + Duration::seconds(wait as i64)).to_rfc3339());
            j.push_log(format!("#{} [{}] 网络异常: {}", attempt, tag, err));
        })
        .await;
    }

    async fn spawn_loop(&self, job_id: String, account: AccountConfig, notify_cfg: NotifyConfig, req: GrabRequest, p: Prepared) {
        let me = self.clone();
        let id = job_id.clone();
        let handle = tokio::spawn(async move {
            let mut attempt: u64 = me.jobs.read().await.get(&id).map(|j| j.view.attempts).unwrap_or(0);

            // Phase 1: launch (the final instance, or the seed for resize mode).
            let (inst_id, spec, ad) = match req.existing_instance() {
                Some(existing) => (existing.to_string(), p.specs[0].0.clone(), None),
                None => match me.launch_phase(&id, &account, &notify_cfg, &req, &p, &mut attempt).await {
                    Some((inst_id, spec, ad)) => (inst_id, spec, Some(ad)),
                    None => return,
                },
            };

            // Phase 2 (升降配抢机): keep resizing the instance until it reaches the target.
            let spec = match req.target() {
                None => spec,
                Some(target) => {
                    if ad.is_some() {
                        // Seed just launched: remember it so restart / rerun resizes it instead of launching another.
                        me.log(&id, format!("🌱 小规格实例已创建，开始升配到 {}C/{}G", target.0, target.1)).await;
                        let _ = notify::send_notification(
                            &notify_cfg,
                            "抢到小规格，开始升配",
                            &format!(
                                "账号: {} ({})\n已创建 {} {}C/{}G\n实例 OCID: `{}`\n继续升配到 {}C/{}G…",
                                account.label(),
                                p.client.region,
                                spec.shape,
                                spec.ocpus,
                                spec.memory_in_gbs,
                                inst_id,
                                target.0,
                                target.1
                            ),
                        )
                        .await;
                        // A fresh instance is still PROVISIONING; give it a head start.
                        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    }
                    match me.resize_phase(&id, &account, &notify_cfg, &req, &p.client, &inst_id, target, &mut attempt).await {
                        Some(s) => GrabSpec { shape: spec.shape, ocpus: s.0, memory_in_gbs: s.1 },
                        None => return,
                    }
                }
            };

            me.finish(&id, &account, &notify_cfg, &req, &p.client, &inst_id, &spec, ad.as_deref(), attempt).await;
        });
        if let Some(j) = self.jobs.write().await.get_mut(&job_id) {
            j.handle = Some(handle);
        }
    }

    /// Retry LaunchInstance over specs × ADs. Some((instance id, spec, AD)) on success;
    /// None when the job hit a fatal error (already marked FAILED).
    async fn launch_phase(
        &self,
        id: &str,
        account: &AccountConfig,
        notify_cfg: &NotifyConfig,
        req: &GrabRequest,
        p: &Prepared,
        attempt: &mut u64,
    ) -> Option<(String, GrabSpec, String)> {
        let interval_sec = req.interval_sec.max(10);
        let mut backoff_level: u32 = 0;
        let mut metadata = serde_json::Map::new();
        if !p.ssh_key.trim().is_empty() {
            metadata.insert("ssh_authorized_keys".to_string(), json!(p.ssh_key.trim()));
        }
        if let Some(script) = req.cloud_init_script.as_deref().filter(|s| !s.trim().is_empty()) {
            metadata.insert("user_data".to_string(), json!(B64.encode(script.as_bytes())));
        }
        loop {
            for (spec, image_id) in &p.specs {
                for ad in &p.ads {
                    *attempt += 1;
                    let mut payload = json!({
                        "availabilityDomain": ad,
                        "compartmentId": p.client.compartment_id(),
                        "displayName": req.display_name,
                        "shape": spec.shape,
                        "createVnicDetails": { "subnetId": p.subnet_id, "assignPublicIp": true },
                        "sourceDetails": { "sourceType": "image", "imageId": image_id, "bootVolumeSizeInGBs": req.boot_volume_gb },
                        "metadata": metadata
                    });
                    if spec.shape.contains("Flex") {
                        payload["shapeConfig"] = json!({ "ocpus": spec.ocpus, "memoryInGBs": spec.memory_in_gbs });
                    }
                    let tag = format!("{} {}C/{}G @{}", spec.shape.trim_start_matches("VM.Standard."), spec.ocpus, spec.memory_in_gbs, crate::oci::short_ad(ad));

                    let wait_sec: u64 = match compute::launch_instance_raw(&p.client, &payload).await {
                        Ok(resp) if resp.ok => {
                            let inst_id = resp.body.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let n = *attempt;
                            self.with_job(id, |j| {
                                j.view.attempts = n;
                                j.view.next_retry_at = None;
                                j.view.last_error = None;
                                j.view.created_instance_id = Some(inst_id.clone());
                                j.view.shape = spec.shape.clone();
                                j.view.ocpus = spec.ocpus;
                                j.view.memory_in_gbs = spec.memory_in_gbs;
                                // Persisted right away so a restart never launches a second instance.
                                if req.target().is_none() {
                                    j.view.status = "SUCCEEDED".to_string();
                                } else {
                                    j.view.phase = Some("resize".into());
                                    if let Some(r) = j.view.request.as_mut() {
                                        r.resize_instance_id = Some(inst_id.clone());
                                    }
                                }
                                j.push_log(format!("🎉 第 {} 次成功创建！{} | OCID={}", n, tag, inst_id));
                            })
                            .await;
                            self.persist().await;
                            return Some((inst_id, spec.clone(), ad.clone()));
                        }
                        Ok(resp) => {
                            let msg = resp.body.get("message").and_then(|v| v.as_str()).unwrap_or("Unknown error").to_string();
                            let status = resp.status;
                            // LimitExceeded on one spec is not fatal while smaller fallbacks remain.
                            let is_limit = msg.contains("LimitExceeded") || msg.to_ascii_lowercase().contains("limit");
                            let fatal = matches!(status, 400 | 401 | 403 | 404) && !is_capacity_error(status, &msg) && !(is_limit && p.specs.len() > 1);
                            let wait = self.note_retry(id, *attempt, &tag, status, &msg, interval_sec, req.jitter_sec, &mut backoff_level).await;
                            if fatal {
                                self.fail(id, "遇到不可重试的错误，任务停止".to_string()).await;
                                let _ = notify::send_notification(notify_cfg, "抢机任务失败", &format!("{}：HTTP {} {}", account.label(), status, msg)).await;
                                return None;
                            }
                            wait
                        }
                        Err(err) => {
                            let wait = interval_sec + rand::rng().random_range(0..=req.jitter_sec);
                            self.note_net_error(id, *attempt, &tag, &err, wait).await;
                            wait
                        }
                    };
                    tokio::time::sleep(std::time::Duration::from_secs(wait_sec)).await;
                }
            }
        }
    }

    /// 升降配抢机: retry UpdateInstance(shapeConfig) until the instance runs with the
    /// target spec. Capacity errors and resizes that do not stick are retried; the
    /// instance keeps whatever spec it had (or the last step reached) in between.
    /// Returns the final (ocpus, memory) or None on a fatal error.
    #[allow(clippy::too_many_arguments)]
    async fn resize_phase(
        &self,
        id: &str,
        account: &AccountConfig,
        notify_cfg: &NotifyConfig,
        req: &GrabRequest,
        client: &OciClient,
        inst_id: &str,
        target: (f64, f64),
        attempt: &mut u64,
    ) -> Option<(f64, f64)> {
        let interval_sec = req.interval_sec.max(10);
        let mut backoff_level: u32 = 0;
        let mut waiting_logged = false;
        let path = format!("/20160918/instances/{}", inst_id);
        loop {
            let inst = match get_instance(client, inst_id).await {
                Ok(i) => i,
                Err(e) => {
                    let wait = interval_sec + rand::rng().random_range(0..=req.jitter_sec);
                    self.note_net_error(id, *attempt, "读取实例", &e, wait).await;
                    tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                    continue;
                }
            };
            self.with_job(id, |j| {
                j.view.ocpus = inst.ocpus;
                j.view.memory_in_gbs = inst.memory_in_gbs;
            })
            .await;
            if matches!(inst.state.as_str(), "TERMINATED" | "TERMINATING") {
                self.fail(id, "实例已被终止，升配任务停止".to_string()).await;
                let _ = notify::send_notification(notify_cfg, "升配抢机失败", &format!("{}：实例已被终止", account.label())).await;
                return None;
            }
            if same(inst.ocpus, target.0) && same(inst.memory_in_gbs, target.1) && matches!(inst.state.as_str(), "RUNNING" | "STOPPED") {
                return Some(target);
            }
            if !matches!(inst.state.as_str(), "RUNNING" | "STOPPED") {
                if !waiting_logged {
                    self.log(id, format!("实例状态 {}，等它就绪后再升配", inst.state)).await;
                    waiting_logged = true;
                }
                tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                continue;
            }
            waiting_logged = false;

            let (nc, nm) = next_step((inst.ocpus, inst.memory_in_gbs), target, req.resize_step);
            let verb = if nc > inst.ocpus || (same(nc, inst.ocpus) && nm > inst.memory_in_gbs) { "升配" } else { "降配" };
            let tag = format!("{} {}C/{}G → {}C/{}G", verb, inst.ocpus, inst.memory_in_gbs, nc, nm);
            *attempt += 1;
            let body = json!({ "shapeConfig": { "ocpus": nc, "memoryInGBs": nm } });
            let wait_sec = match client.request(reqwest::Method::PUT, &client.iaas_host(), &path, Some(&body)).await {
                Ok(resp) if resp.ok => {
                    let n = *attempt;
                    self.with_job(id, |j| {
                        j.view.attempts = n;
                        j.view.next_retry_at = None;
                        j.push_log(format!("#{} [{}] 已提交，等待生效（实例会重启）", n, tag));
                    })
                    .await;
                    match self.wait_resize(client, inst_id, (nc, nm), &inst).await {
                        Ok(()) => {
                            self.with_job(id, |j| {
                                j.view.last_error = None;
                                j.view.ocpus = nc;
                                j.view.memory_in_gbs = nm;
                                j.push_log(format!("✅ 已生效：{}C/{}G", nc, nm));
                            })
                            .await;
                            self.persist().await;
                            backoff_level = 0;
                            continue; // next step, or the success check at the top
                        }
                        Err(why) => {
                            let wait = interval_sec + rand::rng().random_range(0..=req.jitter_sec);
                            self.with_job(id, |j| {
                                j.view.last_error = Some(why.clone());
                                j.view.next_retry_at = Some((Utc::now() + Duration::seconds(wait as i64)).to_rfc3339());
                                j.push_log(format!("#{} [{}] 未生效：{}", n, tag, why));
                            })
                            .await;
                            wait
                        }
                    }
                }
                Ok(resp) => {
                    let msg = resp.body.get("message").and_then(|v| v.as_str()).unwrap_or("Unknown error").to_string();
                    let status = resp.status;
                    // 409 = instance busy (a previous change still applying); capacity = the point of this job.
                    let fatal = matches!(status, 400 | 401 | 403 | 404) && !is_capacity_error(status, &msg);
                    let wait = self.note_retry(id, *attempt, &tag, status, &msg, interval_sec, req.jitter_sec, &mut backoff_level).await;
                    if fatal {
                        let hint = if msg.to_ascii_lowercase().contains("limit") || msg.to_ascii_lowercase().contains("quota") {
                            "（账号额度不够目标规格，请先在「配额」页确认 A1 上限，或调低目标）"
                        } else {
                            ""
                        };
                        self.fail(id, format!("遇到不可重试的错误，任务停止{}", hint)).await;
                        let _ = notify::send_notification(notify_cfg, "升配抢机失败", &format!("{}：HTTP {} {}", account.label(), status, msg)).await;
                        return None;
                    }
                    wait
                }
                Err(err) => {
                    let wait = interval_sec + rand::rng().random_range(0..=req.jitter_sec);
                    self.note_net_error(id, *attempt, &tag, &err, wait).await;
                    wait
                }
            };
            tokio::time::sleep(std::time::Duration::from_secs(wait_sec)).await;
        }
    }

    /// After an accepted UpdateInstance: wait until the instance settles with the new
    /// spec. Err(reason) when it settles back on the old one or never gets there.
    async fn wait_resize(&self, client: &OciClient, inst_id: &str, want: (f64, f64), before: &InstSnap) -> std::result::Result<(), String> {
        let started = std::time::Instant::now();
        let mut saw_transition = false;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
            let elapsed = started.elapsed().as_secs();
            let Ok(now) = get_instance(client, inst_id).await else {
                if elapsed > 900 {
                    return Err("15 分钟内无法确认结果".into());
                }
                continue;
            };
            let settled = matches!(now.state.as_str(), "RUNNING" | "STOPPED");
            if settled && same(now.ocpus, want.0) && same(now.memory_in_gbs, want.1) {
                return Ok(());
            }
            if matches!(now.state.as_str(), "TERMINATED" | "TERMINATING") {
                return Err("实例已被终止".into());
            }
            if !settled {
                saw_transition = true;
            }
            let unchanged = same(now.ocpus, before.ocpus) && same(now.memory_in_gbs, before.memory_in_gbs);
            if settled && unchanged && (saw_transition || elapsed > 180) {
                return Err(format!("实例回到 {} 且仍是 {}C/{}G，多半是宿主机容量不足", now.state, now.ocpus, now.memory_in_gbs));
            }
            if elapsed > 900 {
                return Err(format!("15 分钟后仍是 {} {}C/{}G", now.state, now.ocpus, now.memory_in_gbs));
            }
        }
    }

    /// Success: public IP lookup, post-actions, notifications.
    #[allow(clippy::too_many_arguments)]
    async fn finish(&self, id: &str, account: &AccountConfig, notify_cfg: &NotifyConfig, req: &GrabRequest, client: &OciClient, inst_id: &str, spec: &GrabSpec, ad: Option<&str>, attempt: u64) {
        let resized = req.target().is_some();
        self.with_job(id, |j| {
            j.view.attempts = attempt;
            j.view.status = "SUCCEEDED".to_string();
            j.view.next_retry_at = None;
            j.view.last_error = None;
            j.view.ocpus = spec.ocpus;
            j.view.memory_in_gbs = spec.memory_in_gbs;
            if resized {
                j.push_log(format!("🎉 升降配抢机成功！实例已是 {}C/{}G", spec.ocpus, spec.memory_in_gbs));
            }
        })
        .await;
        self.persist().await;
        // A fresh launch needs a moment before its VNIC shows a public IP.
        if ad.is_some() && !resized {
            tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        }
        let pub_ip = compute::list_instances_enriched(client)
            .await
            .ok()
            .and_then(|l| l.into_iter().find(|i| i.id == inst_id))
            .and_then(|i| i.public_ip);
        self.with_job(id, |j| {
            j.view.public_ip = pub_ip.clone();
            if let Some(ref ip) = pub_ip {
                j.push_log(format!("🌐 公网 IP: {}", ip));
            }
        })
        .await;
        self.persist().await;
        let mut post_notes = Vec::new();
        if req.post_open_ports {
            let line = match network::list_security_lists(client).await {
                Ok(lists) => {
                    let mut opened = 0usize;
                    for sl in lists {
                        if network::open_all_ports(client, &sl.id).await.is_ok() {
                            opened += 1;
                        }
                    }
                    format!("🛡️ 已自动放通 {} 个安全列表全端口", opened)
                }
                Err(e) => format!("⚠️ 自动放通安全组失败: {:#}", e),
            };
            post_notes.push(line.clone());
            self.log(id, line).await;
        }
        if req.post_enable_ipv6 {
            let line = match network::enable_ipv6_for_instance(client, inst_id).await {
                Ok(v) => format!("🌐 已自动开启 IPv6: {}", v.get("ipv6").and_then(|x| x.as_str()).unwrap_or("已开启")),
                Err(e) => format!("⚠️ 自动开启 IPv6 失败: {:#}", e),
            };
            post_notes.push(line.clone());
            self.log(id, line).await;
        }
        if !post_notes.is_empty() {
            self.persist().await;
        }
        let extra = if post_notes.is_empty() { String::new() } else { format!("\n{}", post_notes.join("\n")) };
        let msg = format!(
            "账号: {} ({})\n规格: {} ({}C/{}G){}\n{}实例 OCID: `{}`\n公网 IP: `{}`{}",
            account.label(),
            client.region,
            spec.shape,
            spec.ocpus,
            spec.memory_in_gbs,
            if resized { "（升降配）" } else { "" },
            ad.map(|a| format!("可用域: {}\n", a)).unwrap_or_default(),
            inst_id,
            pub_ip.as_deref().unwrap_or("分配中"),
            extra
        );
        let name = self.jobs.read().await.get(id).map(|j| j.view.display_name.clone()).unwrap_or_else(|| req.display_name.clone());
        crate::automation::emit(
            crate::automation::Event::new("grab_succeeded", account, &client.region)
                .instance(inst_id, &name)
                .ip(pub_ip.clone())
                .detail(msg.clone()),
        );
        let title = if resized { "升降配抢机成功 🎉" } else { "抢机成功 🎉" };
        let _ = notify::send_notification(notify_cfg, title, &msg).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_step_direct_and_stepped() {
        assert_eq!(next_step((1.0, 6.0), (4.0, 24.0), false), (4.0, 24.0));
        assert_eq!(next_step((1.0, 6.0), (4.0, 24.0), true), (2.0, 12.0));
        assert_eq!(next_step((3.0, 18.0), (4.0, 24.0), true), (4.0, 24.0));
        // going down is always one jump
        assert_eq!(next_step((4.0, 24.0), (1.0, 6.0), true), (1.0, 6.0));
        // memory never shrinks while climbing
        assert_eq!(next_step((1.0, 16.0), (4.0, 24.0), true), (2.0, 16.0));
    }

    #[test]
    fn resize_request_defaults_and_validation() {
        let mut r: GrabRequest = serde_json::from_value(json!({ "account_id": "a", "mode": "resize", "ocpus": 1, "memory_in_gbs": 6 })).unwrap();
        assert_eq!(r.target(), Some((4.0, 24.0)));
        assert!(validate(&r).is_ok());
        r.ocpus = 4.0;
        r.memory_in_gbs = 24.0;
        assert!(validate(&r).is_err());
        let old: GrabRequest = serde_json::from_value(json!({ "account_id": "a" })).unwrap();
        assert_eq!(old.mode, GrabMode::Launch);
        assert_eq!(old.target(), None);
    }
}
