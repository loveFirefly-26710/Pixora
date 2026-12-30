use super::{console::admin, PeerAddr};
use crate::http::finish;
use axum::{
    extract::State,
    http::{HeaderMap, Method},
    response::Response,
    Json,
};
use pixora_core::{AppError, AppState};
use pixora_repo::{get_i64, get_opt_str, get_str, Args};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
type Db = Arc<AppState>;
pub async fn recent(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    if let Err(e) = admin(&s, &h, &m, p).await {
        return e;
    }
    finish::<Value>(async{
        let mut rows=vec![];
        for r in s.repo.db().fetch_all("SELECT b.sha256,b.ext,i.id,i.original_name,i.visibility,i.upload_time,u.uid,u.email,u.nickname FROM images i JOIN blobs b ON b.id=i.blob_id JOIN users u ON u.id=i.owner_id WHERE i.deleted_at IS NULL ORDER BY i.id DESC LIMIT 5",Args::new()).await?{
            let url=s.direct_url(&get_str(&r,"sha256")?,&get_str(&r,"ext")?,false).await;
            rows.push(json!({"url":url,"id":get_i64(&r,"id")?,"name":get_str(&r,"original_name")?,"visibility":get_str(&r,"visibility")?,"time":get_str(&r,"upload_time")?,"uid":get_str(&r,"uid")?,"email":get_str(&r,"email")?,"nickname":get_str(&r,"nickname")?}));
        }
        Ok(json!(rows))
    }.await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Maintenance {
    thumbs: bool,
    retention: i64,
}
pub async fn maintenance(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    if let Err(e) = admin(&s, &h, &m, p).await {
        return e;
    }
    finish::<Value>(async{
        let mut history=vec![];
        for row in s.repo.db().fetch_all("SELECT action,target,created_at FROM audit_logs WHERE action LIKE 'vault.%' OR action IN ('snapshot.run','snapshot.failed','archive.run','archive.failed','thumbs.run','thumbs.failed') ORDER BY id DESC LIMIT 50",Args::new()).await?{
            history.push(json!({"action":get_str(&row,"action")?,"detail":get_opt_str(&row,"target")?,"time":get_str(&row,"created_at")?}));
        }
        Ok(json!({"history":history,"thumbs":s.settings.bool("jobs.thumbs",true).await?,"retention":s.settings.retention_days().await?}))
    }.await)
}
pub async fn save_maintenance(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Maintenance>,
) -> Response {
    let id = match admin(&s, &h, &m, p).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    finish::<Value>(
        async {
            if !(0..=365).contains(&b.retention) {
                return Err(AppError::bad_request("保留天数限 0–365"));
            }
            s.settings
                .set("recycle.retention_days", &b.retention.to_string())
                .await?;
            s.settings.set_bool("jobs.thumbs", b.thumbs).await?;
            s.audit_detail(
                "maintenance.configure",
                Some(id),
                "jobs",
                json!({"thumbs":b.thumbs,"days":b.retention}),
                None,
            )
            .await;
            Ok(json!({"ok":true}))
        }
        .await,
    )
}
pub async fn run_thumbs(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let id = match admin(&s, &h, &m, p).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    let result = pixora_queue::thumbs::backfill(&s, 40).await;
    let detail = match &result {
        Ok(count) => format!("补齐 {count} 张"),
        Err(_) => "请检查缩略图配置和存储".to_string(),
    };
    s.audit_detail(
        if result.is_ok() {
            "thumbs.run"
        } else {
            "thumbs.failed"
        },
        Some(id),
        &detail,
        json!({}),
        None,
    )
    .await;
    finish(result.map(|_| json!({"last":detail})))
}
