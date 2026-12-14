mod api;
mod auth_guard;
mod backup;
mod cache;
mod config;
mod api_ext;
mod automation;
mod crypto;
mod ddns;
mod health_history;
mod tgbot;
mod updater;
mod selfupdate;
mod tasks;
mod grabber;
mod notify;
mod oci;
mod quick_import;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use config::{AccountConfig, default_config_path, load_config, parse_oci_ini, save_config};
use grabber::{GrabMode, GrabRequest, GrabberManager};
use oci::{OciClient, compute, identity, network};
use std::fs;
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    name = "oci-pilot",
    version,
    about = "OCI Pilot — Oracle Cloud Infrastructure All-in-One Control Plane, Grabber & CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Reset the panel login: clears the password (and 2FA) and signs out every browser.
    /// The running server applies it within a minute; then set a new password in the browser.
    ResetPassword {
        /// Keep two-factor authentication enabled
        #[arg(long)]
        keep_totp: bool,
    },
    /// Copy config.json, master.key and job state into data/backups/<time>/ now
    Backup,
    /// Start the Web UI + REST API server
    Serve {
        #[arg(long, default_value = "0.0.0.0")]
        host: String,
        #[arg(long, default_value_t = 8088)]
        port: u16,
    },
    /// Import an OCI account from standard ~/.oci/config + private key PEM (auto-fetches tenancy name & email)
    AddAccount {
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        config_file: PathBuf,
        #[arg(long)]
        key_file: PathBuf,
        #[arg(long)]
        ssh_pub_file: Option<PathBuf>,
    },
    /// Probe health of one or all configured OCI accounts
    Health {
        #[arg(long)]
        account: Option<String>,
    },
    /// Show Always Free quota usage audit for an account
    Audit {
        #[arg(long)]
        account: String,
    },
    /// List all compute instances with public/private IPs
    Instances {
        #[arg(long)]
        account: String,
    },
    /// Power control: START | STOP | SOFTSTOP | RESET | SOFTRESET
    Power {
        #[arg(long)]
        account: String,
        #[arg(long)]
        instance: String,
        #[arg(long)]
        action: String,
    },
    /// Resize a Flex instance (OCPU & RAM)
    Resize {
        #[arg(long)]
        account: String,
        #[arg(long)]
        instance: String,
        #[arg(long)]
        ocpus: f64,
        #[arg(long)]
        memory: f64,
    },
    /// One-click rotate ephemeral public IP of an instance
    ChangeIp {
        #[arg(long)]
        account: String,
        #[arg(long)]
        instance: String,
    },
    /// One-click open all ingress/egress ports (0.0.0.0/0) on a Security List
    OpenPorts {
        #[arg(long)]
        account: String,
        #[arg(long)]
        security_list: String,
    },
    /// Continuously grab an ARM/AMD instance across all ADs until capacity is available
    Grab {
        #[arg(long)]
        account: String,
        #[arg(long, default_value = "VM.Standard.A1.Flex")]
        shape: String,
        #[arg(long, default_value_t = 2.0)]
        ocpus: f64,
        #[arg(long, default_value_t = 12.0)]
        memory: f64,
        #[arg(long, default_value_t = 50)]
        disk: i64,
        #[arg(long, default_value_t = 40)]
        interval: u64,
        #[arg(long, default_value = "oci-pilot-arm")]
        display_name: String,
        /// 升降配抢机: resize to this many OCPUs (launches the spec above first unless --resize-instance)
        #[arg(long)]
        target_ocpus: Option<f64>,
        /// 升降配抢机: target memory in GB (default 6 GB per target OCPU)
        #[arg(long)]
        target_memory: Option<f64>,
        /// 升降配抢机: resize this existing instance instead of launching a seed
        #[arg(long)]
        resize_instance: Option<String>,
        /// 升降配抢机: climb one OCPU at a time
        #[arg(long)]
        step: bool,
    },
}

fn find_account<'a>(accounts: &'a [AccountConfig], query: &str) -> Result<&'a AccountConfig> {
    accounts
        .iter()
        .find(|a| a.id == query || a.name.eq_ignore_ascii_case(query))
        .with_context(|| format!("Account '{}' not found in config", query))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "oci_pilot=info,tower_http=info".into()),
        )
        .init();

    let cli = Cli::parse();
    crypto::init_master_key()?;
    let cfg_path = default_config_path();

    match cli.command {
        Commands::ResetPassword { keep_totp } => {
            let p = auth_guard::request_reset(keep_totp)?;
            println!("已提交重置请求（{}）。", p.display());
            println!("- 服务正在运行：1 分钟内生效；想立即生效可以重启服务（systemctl restart oci-pilot）。");
            println!("- 服务没在运行：下次启动时生效。");
            println!("生效后打开面板，会进入「设置登录密码」页面{}。", if keep_totp { "，两步验证保持开启" } else { "，两步验证也已关闭" });
        }
        Commands::Backup => {
            let b = backup::run(&crypto::data_dir())?;
            println!("已备份到 {}（{}）", crypto::data_dir().join("backups").join(&b.name).display(), b.files.join("、"));
        }
        Commands::Serve { host, port } => {
            api::run_server(&host, port).await?;
        }
        Commands::AddAccount {
            name,
            config_file,
            key_file,
            ssh_pub_file,
        } => {
            let ini = fs::read_to_string(&config_file)?;
            let pem = fs::read_to_string(&key_file)?;
            let ssh_pub = match ssh_pub_file {
                Some(p) => Some(fs::read_to_string(p)?),
                None => None,
            };
            let provided_name = name.unwrap_or_default().trim().to_string();
            let mut acc = parse_oci_ini(provided_name.clone(), &ini, pem, ssh_pub)?;
            let client = OciClient::new(acc.clone())?;
            let ident = identity::fetch_account_identity(&client).await;
            acc.tenancy_name = ident.tenancy_name.clone();
            acc.user_email = ident.user_email.clone();
            if provided_name.is_empty() {
                acc.name = ident
                    .tenancy_name
                    .or(ident.user_email)
                    .unwrap_or_else(|| acc.region.clone());
            }
            let mut cfg = load_config(&cfg_path)?;
            cfg.accounts.push(acc.clone());
            save_config(&cfg_path, &cfg)?;
            println!(
                "Added account '{}' (tenancy={:?}, email={:?}, region={})",
                acc.name, acc.tenancy_name, acc.user_email, acc.region
            );
        }
        Commands::Health { account } => {
            let cfg = load_config(&cfg_path)?;
            let targets: Vec<&AccountConfig> = match account {
                Some(q) => vec![find_account(&cfg.accounts, &q)?],
                None => cfg.accounts.iter().collect(),
            };
            for acc in targets {
                let client = OciClient::new(acc.clone())?;
                let report = identity::health_check(&client).await;
                println!("{}", serde_json::to_string_pretty(&report)?);
            }
        }
        Commands::Audit { account } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let audit = identity::free_tier_audit(&client).await?;
            println!("{}", serde_json::to_string_pretty(&audit)?);
        }
        Commands::Instances { account } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let insts = compute::list_instances_enriched(&client).await?;
            println!("{}", serde_json::to_string_pretty(&insts)?);
        }
        Commands::Power {
            account,
            instance,
            action,
        } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let res = compute::instance_action(&client, &instance, &action).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Resize {
            account,
            instance,
            ocpus,
            memory,
        } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let res = compute::resize_instance(&client, &instance, ocpus, memory, None).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::ChangeIp { account, instance } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let res = network::change_public_ip(&client, &instance).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::OpenPorts {
            account,
            security_list,
        } => {
            let cfg = load_config(&cfg_path)?;
            let client = OciClient::new(find_account(&cfg.accounts, &account)?.clone())?;
            let res = network::open_all_ports(&client, &security_list).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Grab {
            account,
            shape,
            ocpus,
            memory,
            disk,
            interval,
            display_name,
            target_ocpus,
            target_memory,
            resize_instance,
            step,
        } => {
            let cfg = load_config(&cfg_path)?;
            let acc = find_account(&cfg.accounts, &account)?.clone();
            let manager = GrabberManager::default();
            let job = manager
                .start_job(
                    acc.clone(),
                    cfg.notify.clone(),
                    GrabRequest {
                        account_id: acc.id.clone(),
                        display_name,
                        shape,
                        ocpus,
                        memory_in_gbs: memory,
                        boot_volume_gb: disk,
                        interval_sec: interval,
                        os_filter: None,
                        image_id: None,
                        subnet_id: None,
                        ssh_public_key: None,
                        cloud_init_script: None,
                        jitter_sec: 10,
                        region: None,
                        availability_domains: vec![],
                        fallback: vec![],
                        post_open_ports: false,
                        post_enable_ipv6: false,
                        mode: if target_ocpus.is_some() || resize_instance.is_some() { GrabMode::Resize } else { GrabMode::Launch },
                        target_memory_in_gbs: target_memory.or(target_ocpus.map(|c| c * 6.0)),
                        target_ocpus,
                        resize_instance_id: resize_instance,
                        resize_step: step,
                    },
                )
                .await?;
            println!("Grabber started (job_id={}). Press Ctrl+C to stop.", job.id);
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                let jobs = manager.list_jobs().await;
                if let Some(j) = jobs.into_iter().find(|x| x.id == job.id) {
                    if let Some(last) = j.logs.last() {
                        println!("{}", last);
                    }
                    if j.status != "RUNNING" {
                        println!("Grabber finished with status: {}", j.status);
                        break;
                    }
                }
            }
        }
    }

    Ok(())
}
