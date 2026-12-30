use super::PeerAddr;
use crate::http::{error_response, finish, request_context};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, Method},
    response::Response,
    Json,
};
use chrono::Utc;
use pixora_core::{AppError, AppState, Result};
use pixora_repo::{
    model::{get_i64, get_opt_str, get_str},
    Args,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

type Db = Arc<AppState>;

async fn actor(
    s: &Db,
    h: &HeaderMap,
    m: &Method,
    p: PeerAddr,
    admin: bool,
) -> std::result::Result<i64, Response> {
    let ctx = request_context(s, h, p.addr()).await;
    let auth = if admin {
        super::require_admin(s, h, ctx.ip.as_deref(), m, "/admin/reports").await?
    } else {
        super::require_user(s, h, ctx.ip.as_deref(), m).await?
    };
    if auth.via_token {
        return Err(error_response(AppError::forbidden("请通过站内账号操作")));
    }
    Ok(auth.user.id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Complaint {
    image_id: i64,
    reason: String,
    detail: String,
}

pub async fn submit(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Complaint>,
) -> Response {
    let uid = match actor(&s, &h, &m, p, false).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    let result:Result<Value>=async{
        if !matches!(b.reason.as_str(),"copyright"|"privacy"|"inappropriate"|"spam"|"other") || !(1..=500).contains(&b.detail.trim().chars().count()){
            return Err(AppError::bad_request("请选择举报原因并填写 1–500 字说明"));
        }
        let site=s.settings.site(s.config.base_url.as_deref()).await?;
        let image = s.repo.image_access(b.image_id, Some(&site.plaza_album_ids)).await?
            .ok_or_else(|| AppError::not_found("广场图片"))?;
        if image.owner_id == uid {
            return Err(AppError::bad_request("自己的图片请在图库中管理"));
        }
        let db=s.repo.db();
        let now=Utc::now().timestamp();
        if db.count("SELECT COUNT(*) AS total FROM image_reports WHERE reporter_id=? AND submitted_at>?",Args::new().int(uid).int(now-86400)).await?>=20{
            return Err(AppError::bad_request("过去 24 小时内已提交 20 次举报"));
        }
        let id=pixora_crypto::token::random_hex(16)?;
        let insert=db.execute(
            "INSERT INTO image_reports (report_key,reporter_id,image_id,reason,detail,submitted_at,pending_key) VALUES (?,?,?,?,?,?,?)",
            Args::new().text(&id).int(uid).int(b.image_id).text(&b.reason).text(b.detail.trim()).int(now).text(format!("{uid}:{}",b.image_id))
        ).await;
        match insert {
            Err(e) if e.is_unique_violation()=>return Err(AppError::Conflict("这张图片已有你的待处理举报".into())),
            Err(e)=>return Err(e.into()),
            Ok(_)=>{}
        }
        s.audit_detail("report_submit",Some(uid),format!("image:{}",b.image_id),json!({"report":id,"reason":b.reason}),None).await;
        Ok(json!({"id":id}))
    }.await;
    finish(result)
}

#[derive(Deserialize)]
pub struct Filter {
    page: Option<i64>,
    status: Option<String>,
}

pub async fn mine(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Query(q): Query<Filter>,
) -> Response {
    let uid = match actor(&s, &h, &m, p, false).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    finish(list(&s, Some(uid), q).await)
}
pub async fn inbox(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Query(q): Query<Filter>,
) -> Response {
    if let Err(e) = actor(&s, &h, &m, p, true).await {
        return e;
    }
    finish(list(&s, None, q).await)
}
async fn list(s: &Db, owner: Option<i64>, q: Filter) -> Result<Value> {
    let mut sql=String::from("SELECT r.report_key,r.image_id,r.reason,r.detail,r.submitted_at,r.status,r.reply,b.sha256,b.ext FROM image_reports r LEFT JOIN images i ON i.id=r.image_id AND i.deleted_at IS NULL LEFT JOIN blobs b ON b.id=i.blob_id WHERE 1=1");
    let mut args = Args::new();
    if let Some(uid) = owner {
        sql.push_str(" AND r.reporter_id=?");
        args = args.int(uid);
    }
    match q.status.as_deref().unwrap_or("all") {
        "all" => {}
        "pending" => sql.push_str(" AND r.status='pending'"),
        "done" => sql.push_str(" AND r.status<>'pending'"),
        _ => return Err(AppError::bad_request("无效的处理状态")),
    }
    let offset = (q.page.unwrap_or(1).clamp(1, 1000000) - 1) * 20;
    sql.push_str(" ORDER BY r.submitted_at DESC,r.report_key DESC LIMIT 21 OFFSET ?");
    let rows = s.repo.db().fetch_all(&sql, args.int(offset)).await?;
    let mut items = Vec::new();
    for row in rows.iter().take(20) {
        let mut item = json!({
            "id":get_str(row,"report_key")?,"image_id":get_i64(row,"image_id")?,
            "reason":get_str(row,"reason")?,"detail":get_str(row,"detail")?,
            "submitted_at":get_i64(row,"submitted_at")?,"status":get_str(row,"status")?,
            "reply":get_str(row,"reply")?
        });
        if owner.is_none() {
            if let Some(hash) = get_opt_str(row, "sha256")? {
                item["url"] = json!(s.direct_url(&hash, &get_str(row, "ext")?, false).await);
            }
        }
        items.push(item);
    }
    Ok(json!({"items":items,"more":rows.len()>20}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    action: String,
    reply: String,
}
pub async fn review(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path(id): Path<String>,
    Json(b): Json<Decision>,
) -> Response {
    let admin = match actor(&s, &h, &m, p, true).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    let result:Result<Value>=async{
        if !matches!(b.action.as_str(),"takedown"|"private"|"dismissed"|"unavailable") || !(1..=300).contains(&b.reply.trim().chars().count()){
            return Err(AppError::bad_request("请选择处理方式并填写 1–300 字反馈"));
        }
        let db=s.repo.db();
        let mut tx=db.pool().begin().await.map_err(pixora_repo::RepoError::from)?;
        let n=sqlx::query(&db.sql("UPDATE image_reports SET status=?,reply=?,reviewer_id=?,reviewed_at=?,pending_key=NULL WHERE report_key=? AND status='pending'"))
            .bind(&b.action).bind(b.reply.trim()).bind(admin).bind(Utc::now().timestamp()).bind(&id)
            .execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?.rows_affected();
        if n!=1{return Err(AppError::Conflict("该举报已处理或不存在".into()));}
        let row=sqlx::query(&db.sql("SELECT image_id FROM image_reports WHERE report_key=?"))
            .bind(&id).fetch_one(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        let image=get_i64(&row,"image_id")?;
        if b.action=="takedown"{
            let n=sqlx::query(&db.sql("UPDATE images SET visibility='private',taken_down=1 WHERE id=? AND deleted_at IS NULL AND taken_down=0"))
                .bind(image).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?.rows_affected();
            if n!=1{return Err(AppError::Conflict("图片已下架或已删除，请选择已不可见".into()))}
        }else if b.action=="private"{
            let changed=sqlx::query(&db.sql("UPDATE images SET visibility='private' WHERE id=? AND visibility='public' AND deleted_at IS NULL"))
                .bind(image).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?.rows_affected();
            if changed==0{return Err(AppError::Conflict("图片已不公开，请选择已不可见".into()));}
        }else if b.action=="unavailable"{
            let visible=sqlx::query(&db.sql("SELECT id FROM images WHERE id=? AND deleted_at IS NULL AND visibility='public'"))
                .bind(image).fetch_optional(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
            if visible.is_some(){return Err(AppError::Conflict("图片仍为公开状态".into()));}
        }
        tx.commit().await.map_err(pixora_repo::RepoError::from)?;
        s.audit_detail("report_review",Some(admin),format!("image:{image}"),json!({"report":id,"action":b.action}),None).await;
        Ok(json!({"ok":true}))
    }.await;
    finish(result)
}
