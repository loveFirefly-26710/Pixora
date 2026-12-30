//! Built-in recovery jobs, shared by manual execution and the server timer.
mod archive;
mod database;
mod remote;
mod transfer;
use super::{console::admin, PeerAddr};
use crate::http::{error_response, finish};
use anyhow::{ensure, Context, Result};
use archive::{root, Manifest};
use axum::{
    body::Body,
    extract::{Multipart, Path, State},
    http::{HeaderMap, Method},
    response::Response,
    Json,
};
use chrono::{Timelike, Utc};
use pixora_core::{AppError, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
use tokio::{fs, io::AsyncWriteExt};
use tokio_util::io::ReaderStream;
type Db = Arc<AppState>;

const JOBS: &[&str] = &[
    "site-backup",
    "site-snapshot",
    "db-backup",
    "db-snapshot",
    "logs",
    "sessions",
    "actions",
    "team-events",
    "traffic",
];
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    job: String,
    enabled: bool,
    hour: u8,
    minute: u8,
    keep: u16,
    targets: Vec<i64>,
}
async fn plan(s: &AppState, job: &str) -> Result<Plan> {
    ensure!(JOBS.contains(&job));
    let saved = s.settings.string(&format!("vault.plan.{job}"), "").await?;
    if saved.is_empty() {
        return Ok(Plan {
            job: job.into(),
            enabled: false,
            hour: 2,
            minute: 0,
            keep: 7,
            targets: vec![],
        });
    }
    Ok(serde_json::from_str(&saved)?)
}
async fn log(s: &AppState, id: Option<i64>, action: &str, detail: &str) {
    s.audit_detail(action, id, detail, json!({}), None).await;
}
async fn run(s: &AppState, p: &Plan, actor: Option<i64>) -> Result<Value> {
    let m = match database::capture(s, &p.job).await {
        Ok(m) => m,
        Err(e) => {
            log(s, actor, "vault.failed", &p.job).await;
            if p.job.starts_with("site-") {
                s.settings.set("vault.failed", "1").await?;
            }
            return Err(e);
        }
    };
    let mut failed = vec![];
    for &target in &p.targets {
        if remote::push(s, &m, target).await.is_err() {
            failed.push(target);
        }
    }
    if failed.is_empty() {
        if let Err(e) = archive::prune(s, &p.job, p.keep as usize).await {
            tracing::warn!(error=%e,"保留所有版本，清理未完成");
            log(s, actor, "vault.cleanup", &p.job).await;
        }
    }
    if m.full() {
        s.settings
            .set("vault.failed", if failed.is_empty() { "0" } else { "1" })
            .await?;
    }
    let action = if failed.is_empty() {
        "vault.run"
    } else {
        "vault.partial"
    };
    let detail = format!(
        "{} · {}{}",
        p.job,
        m.id,
        if failed.is_empty() {
            String::new()
        } else {
            format!(" · 远端失败 {failed:?}")
        }
    );
    log(s, actor, action, &detail).await;
    Ok(json!({"version":m.summary(),"failed":failed}))
}
pub async fn tick(s: &AppState) -> Result<()> {
    let Ok(_guard) = LOCK.try_lock() else {
        return Ok(());
    };
    if root(s).join("pending").try_exists()? {
        return Ok(());
    }
    let now = Utc::now() + chrono::Duration::hours(8);
    let today = now.date_naive().to_string();
    for job in JOBS {
        let p = plan(s, job).await?;
        if !p.enabled || (now.hour(), now.minute()) < (p.hour as u32, p.minute as u32) {
            continue;
        }
        let key = format!("vault.day.{job}");
        if s.settings.string(&key, "").await? == today {
            continue;
        }
        s.settings.set(&key, &today).await?;
        if let Err(e) = run(s, &p, None).await {
            tracing::warn!(job,error=%e,"定时任务未完成");
        }
    }
    Ok(())
}
async fn pending(s: &AppState) -> Result<Option<String>> {
    let path = root(s).join("pending");
    if !path.try_exists()? {
        return Ok(None);
    }
    let raw = archive::open(s, &fs::read(path).await?)?;
    let id = std::str::from_utf8(&raw)?
        .strip_prefix("restore:")
        .context("confirmation")?;
    ensure!(archive::valid_hex(id, 32));
    Ok(Some(id.to_string()))
}
/// Called once, before the listener and all workers. Claim first so a failure
/// cannot silently retry on the next boot.
pub async fn apply_pending(s: &AppState) -> Result<bool> {
    let Some(id) = pending(s).await? else {
        return Ok(false);
    };
    let dir = root(s);
    fs::rename(dir.join("pending"), dir.join("claimed")).await?;
    let result: Result<()> = async {
        let m = Manifest::load(s, &id).await?;
        m.check(s).await?;
        let safety = match database::capture(s, "site-snapshot").await {
            Ok(v) => v,
            Err(err) if m.full() => {
                tracing::warn!(error=%err,"当前图片无法全部读取，先保护数据库再恢复完整备份");
                database::capture(s, "db-snapshot").await?
            }
            Err(e) => return Err(e),
        };
        tracing::info!(version=%safety.id,"恢复前保护快照已保存");
        database::restore(s, &m).await?;
        Ok(())
    }
    .await;
    let _ = fs::remove_file(dir.join("claimed")).await;
    if let Err(err) = result {
        tracing::error!(error=%err,"恢复未完成，数据库未切换");
        log(s, None, "vault.failed", &format!("恢复失败 · {id}")).await;
        return Ok(false);
    }
    log(s, None, "vault.restore", &id).await;
    Ok(true)
}
fn fail(err: anyhow::Error, tip: &str) -> Response {
    tracing::warn!(cause=%err,"数据保护任务失败");
    error_response(AppError::bad_request(tip.to_owned()))
}
fn respond(result: Result<Value>, tip: &str) -> Response {
    match result {
        Ok(v) => finish(Ok(v)),
        Err(e) => fail(e, tip),
    }
}
pub async fn status(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    if let Err(e) = admin(&s, &h, &m, p).await {
        return e;
    }
    let result = async {
        let failed = s.settings.string("vault.failed", "0").await? == "1";
        let (versions, unreadable) = archive::catalog(&s).await?;
        let last = versions.iter().find(|v| v.full());
        let state = if unreadable > 0 {
            "invalid"
        } else if failed {
            "failed"
        } else if last.is_some() {
            "ok"
        } else {
            "unknown"
        };
        Ok(json!({
            "state":state, "last_success":last.map(|v|v.time/1000),
            "size_bytes":last.map(|v|v.bytes)
        }))
    }
    .await;
    respond(result, "读取备份状态失败，请检查数据目录和主密钥")
}
pub async fn list(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    if let Err(e) = admin(&s, &h, &m, p).await {
        return e;
    }
    let result = async {
        let mut plans = vec![];
        for job in JOBS {
            plans.push(plan(&s, job).await?);
        }
        let (readable, unreadable) = archive::catalog(&s).await?;
        let versions = readable.iter().map(Manifest::summary).collect::<Vec<_>>();
        Ok(json!({
            "plans":plans, "versions":versions, "unreadable":unreadable,
            "remote":remote::options(&s).await?, "pending":pending(&s).await?
        }))
    }
    .await;
    respond(result, "无法读取任务，请检查主密钥和版本文件")
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Plan { plan: Plan },
    Run { job: String },
    Verify { id: String },
    Delete { id: String },
    Restore { id: String, password: String },
    Cancel,
    Transfer { config: Option<transfer::Transfer> },
    Push { id: String, target: i64 },
    Pull { id: String, target: i64 },
    Index { target: i64 },
}
fn busy() -> Response {
    error_response(AppError::bad_request("已有任务正在运行，请稍后重试"))
}
pub async fn action(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(body): Json<Action>,
) -> Response {
    let uid = match admin(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(_guard) = LOCK.try_lock() else {
        return busy();
    };
    if root(&s).join("pending").exists() && !matches!(body, Action::Cancel | Action::Verify { .. })
    {
        return error_response(AppError::bad_request("已安排恢复，请重启服务或先取消恢复"));
    }
    let mut tip = "操作失败，请检查磁盘空间、主密钥和数据完整性";
    let result: Result<Value> = async {
        let actor = Some(uid);
        match body {
            Action::Plan { plan: p } => {
                tip = "计划无效，请检查任务、时间、保留数量和冗余目标";
                ensure!(
                    JOBS.contains(&p.job.as_str())
                        && p.hour < 24
                        && p.minute < 60
                        && (1..=365).contains(&p.keep)
                        && p.targets.len() <= 16
                );
                let opts = remote::options(&s).await?;
                for (i, id) in p.targets.iter().enumerate() {
                    ensure!(
                        !p.targets[..i].contains(id)
                            && opts["choices"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|v| v["id"] == *id)
                    );
                }
                s.settings
                    .set(
                        &format!("vault.plan.{}", p.job),
                        &serde_json::to_string(&p)?,
                    )
                    .await?;
                log(&s, actor, "vault.plan", &p.job).await;
            }
            Action::Run { job } => return run(&s, &plan(&s, &job).await?, actor).await,
            Action::Transfer { config } => {
                tip = "请检查协议、主机名、端口、用户和相对目录。更改 FTP 地址后需要重新输入密码";
                transfer::Transfer::save(&s, config).await?;
                log(&s, actor, "vault.target", "传输配置").await;
            }
            Action::Delete { id } => {
                tip = "删除失败，请刷新版本列表，检查是否存在损坏的清单或待恢复任务";
                let removed = archive::delete_local(&s, &id).await?;
                log(&s, actor, "vault.delete", &id).await;
                return Ok(json!({"ok":true,"removed":removed}));
            }
            Action::Verify { id } => {
                Manifest::load(&s, &id).await?.check(&s).await?;
            }
            Action::Restore { id, password } => {
                tip = "管理员密码有误";
                let user = s
                    .repo
                    .find_user_by_id(uid)
                    .await?
                    .context("administrator")?;
                ensure!(s.verify_password(&password, &user.password_hash).await?);
                tip = "版本校验失败，恢复需要相同的数据库类型及主密钥";
                let v = Manifest::load(&s, &id).await?;
                ensure!(!v.records() && v.dialect == s.repo.db().dialect().as_str());
                v.check(&s).await?;
                archive::atomic(
                    root(&s).join("pending"),
                    &archive::seal(&s, format!("restore:{id}").as_bytes())?,
                )
                .await?;
                log(&s, actor, "vault.pending", &id).await;
            }
            Action::Cancel => {
                fs::remove_file(root(&s).join("pending")).await?;
                log(&s, actor, "vault.cancel", "已取消恢复").await;
            }
            Action::Push { id, target } => {
                tip = "远端写入或回读校验失败，本机版本已保留";
                let v = Manifest::load(&s, &id).await?;
                v.check(&s).await?;
                remote::push(&s, &v, target).await?;
                log(&s, actor, "vault.push", &id).await;
            }
            Action::Pull { id, target } => {
                tip = "无法获取远端版本，请检查版本编号、主密钥及存储权限";
                fs::create_dir_all(root(&s)).await?;
                remote::pull(&s, target, &id).await?;
                log(&s, actor, "vault.pull", &id).await;
            }
            Action::Index { target } => {
                tip = "未能读取远端索引，请检查是否已备份到此目标，或直接输入版本编号";
                return Ok(json!({"versions":remote::index(&s,target).await?}));
            }
        }
        Ok(json!({"ok":true}))
    }
    .await;
    respond(result, tip)
}
pub async fn download(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path(id): Path<String>,
) -> Response {
    let uid = match admin(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(_guard) = LOCK.try_lock() else {
        return busy();
    };
    let result: Result<Response> = async {
        let v = Manifest::load(&s, &id).await?;
        let file = v.export(&s).await?;
        let ext = if v.records() { "jsonl" } else { "pxb" };
        log(&s, Some(uid), "vault.export", &id).await;
        Ok(Response::builder()
            .header(
                "Content-Disposition",
                format!("attachment; filename=\"pixora-{}-{id}.{ext}\"", v.job),
            )
            .header("Content-Type", "application/octet-stream")
            .header("Cache-Control", "private, no-store")
            .header("Content-Length", file.metadata().await?.len())
            .body(Body::from_stream(ReaderStream::new(file)))?)
    }
    .await;
    result.unwrap_or_else(|e| fail(e, "导出失败，请检查版本文件是否完整"))
}
pub async fn upload(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path((token, offset, last)): Path<(String, u64, u8)>,
    mut body: Multipart,
) -> Response {
    let uid = match admin(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Ok(_guard) = LOCK.try_lock() else {
        return busy();
    };
    respond(
        async {
            ensure!(archive::valid_hex(&token, 32) && last <= 1 && pending(&s).await?.is_none());
            fs::create_dir_all(root(&s)).await?;
            let path = root(&s).join(format!("{uid}-{token}.part"));
            let mut out = fs::OpenOptions::new()
                .create_new(offset == 0)
                .append(true)
                .open(&path)
                .await?;
            ensure!(out.metadata().await?.len() == offset);
            let mut field = body.next_field().await?.context("file")?;
            let mut len = 0;
            while let Some(bytes) = field.chunk().await? {
                len += bytes.len();
                ensure!(len <= 8 * 1024 * 1024);
                out.write_all(&bytes).await?;
            }
            out.flush().await?;
            drop(out);
            ensure!(len > 0);
            if last == 1 {
                let result = archive::import(&s, fs::File::open(&path).await?).await;
                let _ = fs::remove_file(path).await;
                let v = result?;
                log(&s, Some(uid), "vault.import", &v.id).await;
                return Ok(json!({"version":v.summary()}));
            }
            Ok(json!({"offset":offset+len as u64}))
        }
        .await,
        "导入失败，请检查文件完整性、主密钥及可用空间",
    )
}

#[cfg(test)]
mod tests;
