//! Owner-only share management. Status and filters are applied before pagination.
use super::{
    sharing::{owner, share_response},
    PeerAddr,
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, Method},
    response::Response,
    Json,
};
use chrono::Utc;
use pixora_core::{AppError, AppState, Result};
use pixora_crypto::token::token_hash;
use pixora_repo::{get_i64, get_opt_str, get_str, Args};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};

const FOREVER: i64 = 253402300799;
type Db = Arc<AppState>;

pub(super) fn check_options(name: &str, minutes: i64, expiry: i64) -> Result<&str> {
    let project = name.trim();
    if project.chars().count() > 40 || project.chars().any(char::is_control) {
        return Err(AppError::bad_request(
            "项目名最多 40 个字符，不能包含控制字符",
        ));
    }
    if !matches!(minutes, 0 | 15 | 60 | 1440 | 4320) || (expiry == FOREVER && minutes != 0) {
        return Err(AppError::bad_request(
            "请选择有效的到期提醒时间，长期链接请关闭提醒",
        ));
    }
    Ok(project)
}

#[derive(Deserialize, Default)]
pub struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    q: Option<String>,
    project: Option<String>,
    ungrouped: Option<bool>,
    status: Option<String>,
}

// Snapshot membership is stored in image_ids. Derive a live cover in SQL so a
// moved, removed or moderated image cannot appear, even on filtered pages.
fn cover_join(s: &AppState) -> String {
    let ids=s.repo.db().sql_v(
        "jsonb_array_elements_text(s.image_ids::jsonb) AS j(value) JOIN images i ON i.id=CAST(j.value AS BIGINT)",
        "JSON_TABLE(s.image_ids, '$[*]' COLUMNS (image_id BIGINT PATH '$')) AS j JOIN images i ON i.id=j.image_id",
        "json_each(s.image_ids) AS j JOIN images i ON i.id=j.value"
    );
    format!(" LEFT JOIN images c ON c.id=(SELECT MAX(i.id) FROM {ids} WHERE i.owner_id=s.owner_id AND i.deleted_at IS NULL AND i.taken_down=0
      AND (s.album_id=0 OR (i.album_id=s.album_id AND EXISTS(SELECT 1 FROM albums a WHERE a.id=s.album_id AND a.owner_id=s.owner_id AND a.deleted_at IS NULL))))")
}

fn active(now: i64) -> String {
    format!("s.stopped=0 AND s.expires_at>{now} AND (s.max_views=0 OR s.views<s.max_views)")
}
fn due(now: i64) -> String {
    format!("{} AND s.remind_minutes>0 AND s.expires_at-s.remind_minutes*60<={now} AND c.id IS NOT NULL",active(now))
}

pub async fn reminders(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(
        async {
            let now = Utc::now().timestamp();
            let sql = format!(
                "SELECT COUNT(*) AS total FROM photo_shares s {} WHERE s.owner_id=? AND {}",
                cover_join(&s),
                due(now)
            );
            Ok(json!({"count":s.repo.db().count(&sql,Args::new().int(uid)).await?}))
        }
        .await,
    )
}

pub async fn list(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Query(f): Query<Filter>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(fetch_list(&s, uid, f).await)
}

async fn fetch_list(s: &AppState, uid: i64, f: Filter) -> Result<Value> {
    let db = s.repo.db();
    let now = Utc::now().timestamp();
    let size = f.size.unwrap_or(20).clamp(1, 50);
    let paged = f.page.is_some() || f.size.is_some();
    let mut args = Args::new().int(uid);
    let mut conditions = "s.owner_id=?".to_string();
    if f.ungrouped.unwrap_or(false) {
        conditions.push_str(" AND s.project=''");
    } else if let Some(name) = f.project {
        conditions.push_str(" AND s.project=?");
        args = args.text(name);
    }
    if let Some(text) = f.q.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) {
        if text.chars().count() > 120 {
            return Err(AppError::bad_request("搜索内容最多 120 个字符"));
        }
        let escaped = text
            .replace('!', "!!")
            .replace('%', "!%")
            .replace('_', "!_");
        let term = format!("%{escaped}%");
        conditions.push_str(" AND (LOWER(s.title) LIKE LOWER(?) ESCAPE '!' OR LOWER(s.project) LIKE LOWER(?) ESCAPE '!')");
        args = args.text(&term).text(term);
    }
    let join = cover_join(s);
    let status = f.status.as_deref().unwrap_or("");
    let criterion = match status {
        "" | "active" => format!("{} AND c.id IS NOT NULL", active(now)),
        "due" => due(now),
        // Previous bookmarks must not accidentally select live links.
        "expired" | "stopped" | "exhausted" | "unavailable" => "1=0".to_owned(),
        _ => return Err(AppError::bad_request("未知分享状态")),
    };
    conditions.push_str(" AND ");
    conditions.push_str(&criterion);
    let mut total = 0;
    let mut page = 1;
    let mut limit = "";
    if paged {
        total = db
            .count(
                &format!("SELECT COUNT(*) AS total FROM photo_shares s {join} WHERE {conditions}"),
                args.clone(),
            )
            .await?;
        page = f
            .page
            .unwrap_or(1)
            .clamp(1, ((total + size - 1) / size).max(1));
        limit = "LIMIT ? OFFSET ?";
        args = args.int(size).int((page - 1) * size);
    }
    let sql=format!("SELECT s.code,s.link_cipher,s.access_hash,s.title,s.expires_at,s.views,s.max_views,s.album_id,s.image_ids,s.project,s.remind_minutes,b.sha256,b.ext
        FROM photo_shares s {join} LEFT JOIN blobs b ON b.id=c.blob_id WHERE {conditions}
        ORDER BY s.expires_at,s.code {limit}");
    let rows = db.fetch_all(&sql, args).await?;
    let site = s.settings.site(s.config.base_url.as_deref()).await?;
    let base = if site.base_url.trim().is_empty() {
        s.config.fallback_base_url()
    } else {
        site.base_url
    };
    let prefix = format!("{}/{}", base.trim_end_matches('/'), site.upload_prefix);
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let code = get_str(&r, "code")?;
        let secret = get_opt_str(&r, "link_cipher")?
            .and_then(|v| s.config.master_key.as_ref()?.decrypt_str(&v).ok())
            .filter(|v| token_hash(v) == code);
        let access = get_str(&r, "access_hash")?;
        let protected = secret
            .as_ref()
            .map(|v| token_hash(&format!("{v}:")) != access);
        let preview = match (get_opt_str(&r, "sha256")?, get_opt_str(&r, "ext")?) {
            (Some(hash), Some(ext)) => Some(format!("{prefix}/{hash}.{ext}?thumb=2")),
            _ => None,
        };
        let count = serde_json::from_str::<Vec<i64>>(&get_str(&r, "image_ids")?)
            .unwrap_or_default()
            .len();
        items.push(json!({"code":code,"title":get_str(&r,"title")?,"project":get_str(&r,"project")?,
            "remind_minutes":get_i64(&r,"remind_minutes")?,"expires_at":get_i64(&r,"expires_at")?,
            "views":get_i64(&r,"views")?,"max_views":get_i64(&r,"max_views")?,"album_id":get_i64(&r,"album_id")?,
            "protected":protected,"secret":secret,"preview":preview,"count":count}));
    }
    // Keep existing unpaged session clients working.
    if !paged {
        return Ok(json!(items));
    }
    let projects = project_names(s, uid).await?;
    Ok(json!({"items":items,"total":total,"page":page,"size":size,"projects":projects,"now":now}))
}

async fn project_names(s: &AppState, uid: i64) -> Result<Vec<String>> {
    let sql = format!("SELECT DISTINCT s.project FROM photo_shares s {} WHERE s.owner_id=? AND s.project<>'' AND {} AND c.id IS NOT NULL ORDER BY s.project",cover_join(s),active(Utc::now().timestamp()));
    let rows=s.repo.db().fetch_all(&sql,Args::new().int(uid)).await?;
    let mut names = Vec::with_capacity(rows.len());
    for row in rows {
        names.push(get_str(&row, "project")?);
    }
    Ok(names)
}

pub async fn projects(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(uid) => uid,
        Err(e) => return e,
    };
    share_response(project_names(&s, uid).await.map(|names| json!(names)))
}

#[derive(Deserialize)]
pub struct Options {
    project: String,
    expires_at: i64,
    remind_minutes: i64,
    previous_expiry: i64,
}
pub async fn settings(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path(code): Path<String>,
    Json(b): Json<Options>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(update_settings(&s, uid, code, b).await)
}

async fn update_settings(s: &AppState, uid: i64, code: String, b: Options) -> Result<Value> {
    let project = check_options(&b.project, b.remind_minutes, b.expires_at)?;
    let now = Utc::now().timestamp();
    if b.expires_at <= now
        || (b.expires_at != FOREVER
            && b.expires_at > now + 30 * 86400
            && b.expires_at != b.previous_expiry)
    {
        return Err(AppError::bad_request(
            "到期时间应在未来 30 天内，也可选择长期有效",
        ));
    }
    if b.expires_at != b.previous_expiry
        && s.group_for(uid)
            .await?
            .is_some_and(|g| !g.policy.allow_share)
    {
        return Err(AppError::forbidden("所在用户组未开放修改分享期限"));
    }
    let n=s.repo.db().execute("UPDATE photo_shares SET project=?,expires_at=?,remind_minutes=? WHERE code=? AND owner_id=? AND stopped=0 AND expires_at=? AND expires_at>? AND (max_views=0 OR views<max_views)",
          Args::new().text(project).int(b.expires_at).int(b.remind_minutes).text(code).int(uid).int(b.previous_expiry).int(now)).await?;
    if n == 0 {
        return Err(AppError::Conflict(
            "分享已失效或期限有变，请刷新后确认".into(),
        ));
    }
    Ok(json!({"ok":true}))
}

#[derive(Deserialize)]
pub struct Batch {
    codes: Vec<String>,
    action: String,
    project: Option<String>,
}
pub async fn batch(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Batch>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(apply_batch(&s, uid, b, false).await)
}

// Legacy single-link removal also accepts expired shares.
pub(super) async fn stop_one(s: &AppState, uid: i64, code: String) -> Result<Value> {
    let result = apply_batch(
        s,
        uid,
        Batch {
            action: "stop".into(),
            codes: vec![code],
            project: None,
        },
        true,
    )
    .await?;
    if result["updated"].as_array().is_none_or(Vec::is_empty) {
        return Err(AppError::not_found("分享"));
    }
    Ok(json!({"ok":true}))
}

async fn apply_batch(s: &AppState, uid: i64, b: Batch, include_expired: bool) -> Result<Value> {
    let codes = b.codes.iter().collect::<HashSet<_>>();
    if !(1..=100).contains(&b.codes.len())
        || codes.len() != b.codes.len()
        || b.codes.iter().any(|c| {
            c.len() != 64
                || !c
                    .bytes()
                    .all(|x| x.is_ascii_hexdigit() && !x.is_ascii_uppercase())
        })
    {
        return Err(AppError::bad_request("请选择 1–100 条不同的分享"));
    }
    let project = match b.action.as_str() {
        "stop" => None,
        "group" => Some(check_options(
            b.project
                .as_deref()
                .ok_or_else(|| AppError::bad_request("缺少项目名"))?,
            0,
            FOREVER,
        )?),
        _ => return Err(AppError::bad_request("请选择停止分享或移动项目")),
    };
    let db = s.repo.db();
    let mut tx = db
        .pool()
        .begin()
        .await
        .map_err(pixora_repo::RepoError::from)?;
    let mut updated = Vec::new();
    let mut failed = Vec::new();
    let mut ordered = b.codes.clone();
    ordered.sort();
    let now = if include_expired {
        0
    } else {
        Utc::now().timestamp()
    };
    for code in ordered {
        let result=if let Some(name)=project{
                sqlx::query(&db.sql("UPDATE photo_shares SET project=? WHERE code=? AND owner_id=? AND stopped=0 AND expires_at>?"))
                    .bind(name).bind(&code).bind(uid).bind(now).execute(&mut *tx).await
            }else{
                sqlx::query(&db.sql("DELETE FROM photo_shares WHERE code=? AND owner_id=? AND stopped=0 AND expires_at>?"))
                    .bind(&code).bind(uid).bind(now).execute(&mut *tx).await
            }.map_err(pixora_repo::RepoError::from)?;
        if result.rows_affected() == 1 {
            // share_visits has an ON DELETE CASCADE foreign key.
            updated.push(code);
        } else {
            failed.push(json!({"code":code,"reason":"已停止、已过期或无权操作"}))
        }
    }
    tx.commit().await.map_err(pixora_repo::RepoError::from)?;
    Ok(json!({"updated":updated,"failed":failed}))
}
