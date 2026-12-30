use super::{sharing::owner, PeerAddr};
use crate::http::{error_response, finish};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method},
    response::Response,
    Json,
};
use chrono::Utc;
use pixora_core::{AppError, AppState, Result};
use pixora_repo::{get_i64, get_opt_i64, get_opt_str, get_str, Args, RepoError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

type StateRef = Arc<AppState>;
type Tx<'a> = sqlx::Transaction<'a, sqlx::Any>;

#[derive(Deserialize)]
pub struct Settings {
    name: String,
    quota_bytes: i64,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Settings(Settings),
    Invite {
        uid: String,
        email: String,
        role: String,
    },
    Cover {
        blob_id: i64,
    },
    Accept,
    Leave,
    Role {
        user_id: i64,
        role: String,
    },
    Remove {
        user_id: i64,
    },
    Add {
        ids: Vec<i64>,
    },
    Rename {
        blob_id: i64,
        title: String,
    },
    Delete {
        blob_id: i64,
    },
    Dissolve,
}
#[derive(Deserialize)]
pub struct Page {
    page: Option<i64>,
}

fn display(n: &str, e: &str) -> String {
    format!(
        "{}（{}）",
        if n.is_empty() {
            e.split('@').next().unwrap_or("用户")
        } else {
            n
        },
        e
    )
}
fn label(r: &sqlx::any::AnyRow) -> Result<String> {
    Ok(display(&get_str(r, "nickname")?, &get_str(r, "email")?))
}
fn denied() -> AppError {
    AppError::forbidden("无团队权限或邀请尚未接受")
}
fn valid_name(name: &str, max: usize) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > max || name.chars().any(char::is_control) {
        return Err(AppError::bad_request(format!(
            "名称须为 1–{max} 个可见字符"
        )));
    }
    Ok(name)
}
fn validate_role(manager: &str, role: &str) -> Result<()> {
    if matches!(role, "viewer" | "editor") && matches!(manager, "owner" | "admin")
        || manager == "owner" && role == "admin"
    {
        Ok(())
    } else {
        Err(denied())
    }
}
async fn capacity(
    db: &pixora_repo::Db,
    tx: &mut Tx<'_>,
    owner: i64,
    exclude: &str,
    b: &Settings,
) -> Result<()> {
    valid_name(&b.name, 80)?;
    if b.quota_bytes <= 0 {
        return Err(AppError::bad_request("请输入有效的团队容量"));
    }
    // Serialize reservations per owner, including concurrent creation and quota changes.
    sqlx::query(&db.sql("UPDATE users SET team_slots=team_slots WHERE id=?"))
        .bind(owner)
        .execute(&mut **tx)
        .await
        .map_err(RepoError::from)?;
    let row=sqlx::query(&db.sql("SELECT id FROM users WHERE id=? AND team_slots>(SELECT COUNT(*) FROM teams WHERE owner_id=? AND team_id<>?) AND team_budget-COALESCE((SELECT SUM(quota_bytes) FROM teams WHERE owner_id=? AND team_id<>?),0)>=?"))
        .bind(owner).bind(owner).bind(exclude).bind(owner).bind(exclude).bind(b.quota_bytes).fetch_optional(&mut **tx).await.map_err(RepoError::from)?;
    if row.is_none() {
        return Err(AppError::forbidden("团队数量或总配额不足，请先申请额度"));
    }
    Ok(())
}

async fn event(
    db: &pixora_repo::Db,
    tx: &mut Tx<'_>,
    team: &str,
    actor: i64,
    description: &str,
) -> Result<()> {
    sqlx::query(&db.sql("INSERT INTO team_events(team_id,revision,actor_id,description,happened_at) SELECT team_id,revision,?,?,? FROM teams WHERE team_id=?"))
        .bind(actor).bind(description).bind(Utc::now().timestamp()).bind(team).execute(&mut **tx).await.map_err(RepoError::from)?;
    Ok(())
}

macro_rules! session {
    ($s:ident,$h:ident,$m:ident,$p:ident) => {
        match owner(&$s, &$h, &$m, $p).await {
            Ok(id) => id,
            Err(resp) => return resp,
        }
    };
}

pub async fn create(
    State(s): State<StateRef>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Settings>,
) -> Response {
    let id = session!(s, h, m, p);
    finish::<Value>(async {

        let db=s.repo.db();
        let team=pixora_crypto::token::new_reset_token().map_err(|_|AppError::internal("生成团队编号失败"))?;
        let team=&pixora_crypto::token::token_hash(&team)[..24];
        let mut tx=db.pool().begin().await.map_err(RepoError::from)?;
        capacity(db,&mut tx,id,"",&b).await?;
        sqlx::query(&db.sql("INSERT INTO teams(team_id,name,owner_id,quota_bytes) VALUES(?,?,?,?)"))
            .bind(team).bind(b.name.trim()).bind(id).bind(b.quota_bytes).execute(&mut *tx).await.map_err(RepoError::from)?;
        sqlx::query(&db.sql("INSERT INTO team_members(team_id,user_id,member_role,pending) VALUES(?,?,'owner',0)"))
            .bind(team).bind(id).execute(&mut *tx).await.map_err(RepoError::from)?;
        event(db,&mut tx,team,id,"创建团队").await?;
        tx.commit().await.map_err(RepoError::from)?;
        Ok(json!({"id":team}))
    }.await)
}

pub async fn list(State(s): State<StateRef>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let id = session!(s, h, m, p);
    finish::<Value>(async {
        let mut items=vec![];
        for r in s.repo.db().fetch_all("SELECT t.team_id,t.name,m.member_role,m.pending,u.email,u.nickname,a.email AS sender_email,a.nickname AS sender_name,COALESCE((SELECT i.blob_id FROM team_images i WHERE i.team_id=t.team_id AND i.purge_at IS NULL AND i.blob_id=t.cover_blob),(SELECT i.blob_id FROM team_images i WHERE i.team_id=t.team_id AND i.purge_at IS NULL ORDER BY i.added_at DESC LIMIT 1)) AS cover FROM teams t JOIN users u ON u.id=t.owner_id JOIN team_members m ON m.team_id=t.team_id LEFT JOIN users a ON a.id=m.invited_by WHERE m.user_id=? ORDER BY m.pending DESC,t.name,t.team_id",Args::new().int(id)).await?{
            items.push(json!({"id":get_str(&r,"team_id")?,"name":get_str(&r,"name")?,"role":get_str(&r,"member_role")?,"pending":get_i64(&r,"pending")?!=0,"owner":label(&r)?,"cover":if get_i64(&r,"pending")?==0{get_opt_i64(&r,"cover")?}else{None},
            "sender":match get_opt_str(&r,"sender_email")? {Some(e)=>display(&get_opt_str(&r,"sender_name")?.unwrap_or_default(),&e),None=>label(&r)?}}));
        }
        Ok(json!(items))
    }.await)
}

pub async fn detail(
    State(s): State<StateRef>,
    Path(team): Path<String>,
    Query(q): Query<Page>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
) -> Response {
    let id = session!(s, h, m, p);
    finish::<Value>(async{
        let db=s.repo.db();
        let args=||Args::new().text(&team);
        let info=db.fetch_optional("SELECT t.*,CASE WHEN u.role='admin' AND t.owner_id<>u.id THEN 'admin' ELSE m.member_role END AS member_role,(SELECT COUNT(*) FROM team_images i WHERE i.team_id=t.team_id AND i.purge_at IS NULL) AS total FROM teams t JOIN users u ON t.team_id=? AND u.id=? LEFT JOIN team_members m ON m.team_id=t.team_id AND m.user_id=u.id WHERE m.pending=0 OR u.role='admin'",args().int(id)).await?.ok_or_else(denied)?;
        let role=get_str(&info,"member_role")?;
        let mut members=vec![];
        for r in db.fetch_all("SELECT m.*,u.email,u.nickname FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? ORDER BY m.pending,m.user_id",args()).await?{
            let pending=get_i64(&r,"pending")?!=0;
            if pending && !matches!(role.as_str(),"owner"|"admin"){continue}
            members.push(json!({"user_id":get_i64(&r,"user_id")?,"uid":label(&r)?,"role":get_str(&r,"member_role")?,"pending":pending}));
        }
        let total=get_i64(&info,"total")?;
        let page=q.page.unwrap_or(1).clamp(1,((total+23)/24).max(1));
        let mut images=vec![];
        for r in db.fetch_all("SELECT i.*,b.size FROM team_images i JOIN blobs b ON b.id=i.blob_id WHERE i.team_id=? AND i.purge_at IS NULL ORDER BY i.added_at DESC,i.blob_id DESC LIMIT 24 OFFSET ?",args().int((page-1)*24)).await?{
            images.push(json!({"id":get_i64(&r,"blob_id")?,"title":get_str(&r,"title")?,"size":get_i64(&r,"size")?,"mine":get_opt_i64(&r,"added_by")?==Some(id)}));
        }
        let mut events=vec![];
        for r in db.fetch_all("SELECT e.*,u.email,u.nickname FROM team_events e LEFT JOIN users u ON u.id=e.actor_id WHERE e.team_id=? ORDER BY e.revision DESC LIMIT 50",args()).await?{
            events.push(json!({"uid":label(&r).ok(),"text":get_str(&r,"description")?,"time":get_i64(&r,"happened_at")?}));
        }
        Ok(json!({"name":get_str(&info,"name")?,"role":role,"used":get_i64(&info,"used_bytes")?,"quota":get_i64(&info,"quota_bytes")?,"total":total,"page":page,"members":members,"images":images,"events":events}))
    }.await)
}

pub async fn change(
    State(s): State<StateRef>,
    Path(team): Path<String>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(action): Json<Action>,
) -> Response {
    let actor = session!(s, h, m, p);
    finish(mutate(&s, &team, actor, action).await)
}

async fn mutate(s: &AppState, t: &str, id: i64, a: Action) -> Result<Value> {
    let db = s.repo.db();
    if matches!(&a, Action::Add { .. })
        && s.group_for(id)
            .await?
            .is_some_and(|g| !g.policy.allow_share || !g.policy.allow_upload)
    {
        return Err(AppError::forbidden("用户组未开放上传或分享"));
    }
    if matches!(&a, Action::Invite { .. }) {
        let now = Utc::now().timestamp();
        if db
            .execute(
                "UPDATE users SET invite_after=? WHERE id=? AND invite_after<=?",
                Args::new().int(now + 15).int(id).int(now),
            )
            .await?
            != 1
        {
            return Err(AppError::bad_request("请间隔 15 秒再邀请"));
        }
    }
    let mut tx = db.pool().begin().await.map_err(RepoError::from)?;
    macro_rules! run {
        ($sql:expr,$($v:expr),*)=>{sqlx::query(&db.sql($sql))$(.bind($v))*.execute(&mut *tx).await.map_err(RepoError::from)?.rows_affected()};
    }
    macro_rules! row {
        ($sql:expr,$($v:expr),*)=>{sqlx::query(&db.sql($sql))$(.bind($v))*.fetch_optional(&mut *tx).await.map_err(RepoError::from)?};
    }
    // Serialize membership changes and quota charges for this team before checking permissions.
    run!("UPDATE teams SET revision=revision+1 WHERE team_id=?", t);
    let me=row!("SELECT CASE WHEN u.role='admin' AND t.owner_id<>u.id THEN 'admin' ELSE m.member_role END AS member_role,COALESCE(m.pending,0) AS pending,t.owner_id,u.role AS site_role FROM teams t JOIN users u ON t.team_id=? AND u.id=? LEFT JOIN team_members m ON m.team_id=t.team_id AND m.user_id=u.id WHERE m.user_id IS NOT NULL OR u.role='admin'",t,id).ok_or_else(denied)?;
    let pending = get_i64(&me, "pending")? != 0;
    let owner = get_i64(&me, "owner_id")?;
    let role = get_str(&me, "member_role")?;
    let role = role.as_str();
    let manager = matches!(role, "owner" | "admin");
    let edit = manager || role == "editor";
    if pending && !matches!(a, Action::Accept | Action::Leave) {
        return Err(denied());
    }
    let mut added = 0;
    let description = match a {
        Action::Accept if pending => {
            run!(
                "UPDATE team_members SET pending=0 WHERE team_id=? AND user_id=?",
                t,
                id
            );
            run!("UPDATE team_images SET purge_at=NULL WHERE team_id=? AND added_by=? AND purge_at>?",t,id,Utc::now().timestamp());
            "接受邀请".into()
        }
        Action::Leave if id != owner => {
            run!(
                "DELETE FROM team_members WHERE team_id=? AND user_id=?",
                t,
                id
            );
            if pending {
                "拒绝邀请".into()
            } else {
                "退出团队".into()
            }
        }
        Action::Invite {
            role: new,
            uid,
            email,
        } if manager => {
            validate_role(role, &new)?;
            let uid = uid.trim().trim_start_matches("u_");
            let now = Utc::now().timestamp();
            let invalid = || AppError::bad_request("无法邀请，请核对邮箱、UID 和邀请状态");
            if pixora_core::guest::is_guest_uid(uid) {
                return Err(invalid());
            }
            let account = row!(
                "SELECT id FROM users WHERE uid=? AND LOWER(email)=? AND status='active'",
                uid,
                email.trim().to_lowercase()
            )
            .ok_or_else(invalid)?;
            let target = get_i64(&account, "id")?;
            run!(
                "DELETE FROM team_invite_cooldown WHERE team_id=? AND expires<=?",
                t,
                now
            );
            if row!(
                "SELECT recipient FROM team_invite_cooldown WHERE team_id=? AND recipient=?",
                t,
                target
            )
            .is_some()
            {
                return Err(invalid());
            }
            if row!(
                "SELECT user_id FROM team_members WHERE team_id=? AND user_id=?",
                t,
                target
            )
            .is_some()
            {
                return Err(invalid());
            }
            run!(
                "INSERT INTO team_invite_cooldown(team_id,recipient,expires) VALUES(?,?,?)",
                t,
                target,
                now + 86400
            );
            run!(
                "INSERT INTO team_members(team_id,user_id,member_role,pending,invited_by) VALUES(?,?,?,1,?)",
                t,
                target,
                &new,id
            );
            format!("发出邀请 · 账号 #{target}")
        }
        Action::Role { user_id, .. } | Action::Remove { user_id }
            if manager && user_id != id && user_id != owner =>
        {
            let other = row!(
                "SELECT member_role FROM team_members WHERE team_id=? AND user_id=?",
                t,
                user_id
            )
            .ok_or_else(denied)?;
            validate_role(role, &get_str(&other, "member_role")?)?;
            if let Action::Role { role: new, .. } = a {
                validate_role(role, &new)?;
                run!(
                    "UPDATE team_members SET member_role=? WHERE team_id=? AND user_id=?",
                    &new,
                    t,
                    user_id
                );
                format!(
                    "调整账号 #{user_id} 为 {}",
                    match new.as_str() {
                        "admin" => "管理员",
                        "editor" => "编辑者",
                        _ => "查看者",
                    }
                )
            } else {
                run!(
                    "DELETE FROM team_members WHERE team_id=? AND user_id=?",
                    t,
                    user_id
                );
                run!("UPDATE team_images SET purge_at=? WHERE team_id=? AND added_by=? AND purge_at IS NULL",Utc::now().timestamp()+30*86400,t,user_id);
                format!("移除成员或撤销邀请 · 账号 #{user_id}")
            }
        }
        Action::Cover { blob_id } if manager => {
            if row!("SELECT blob_id FROM team_images WHERE team_id=? AND blob_id=? AND purge_at IS NULL",t,blob_id).is_none(){return Err(denied())}
            run!("UPDATE teams SET cover_blob=? WHERE team_id=?", blob_id, t);
            "更新团队封面".into()
        }
        Action::Settings(b) if id == owner || get_str(&me, "site_role")? == "admin" => {
            capacity(db, &mut tx, owner, t, &b).await?;
            if row!(
                "SELECT team_id FROM teams WHERE team_id=? AND used_bytes>?",
                t,
                b.quota_bytes
            )
            .is_some()
            {
                return Err(AppError::bad_request("不能低于已用容量"));
            }
            run!(
                "UPDATE teams SET name=?,quota_bytes=? WHERE team_id=?",
                b.name.trim(),
                b.quota_bytes,
                t
            );
            "更新团队名称与共享上限".into()
        }
        Action::Dissolve if manager => {
            s.repo.dissolve_team(&mut tx, t).await?;
            tx.commit().await.map_err(RepoError::from)?;
            s.audit_detail("team.dissolve", Some(id), t, json!({}), None)
                .await;
            return Ok(json!({"ok":true}));
        }
        Action::Add { mut ids } if edit => {
            if !(1..=100).contains(&ids.len()) {
                return Err(AppError::bad_request("每次请选择 1–100 张图片"));
            }
            ids.sort_unstable();
            ids.dedup();
            let mut bytes = 0i64;
            for image in ids {
                let item=row!("SELECT i.blob_id,i.original_name,b.size FROM images i JOIN blobs b ON b.id=i.blob_id WHERE i.id=? AND i.owner_id=? AND i.deleted_at IS NULL",image,id).ok_or_else(||AppError::not_found("个人图片"))?;
                let blob = get_i64(&item, "blob_id")?;
                if row!(
                    "SELECT blob_id FROM team_images WHERE team_id=? AND blob_id=?",
                    t,
                    blob
                )
                .is_some()
                {
                    continue;
                }
                let title = get_str(&item, "original_name")?
                    .chars()
                    .take(255)
                    .collect::<String>();
                if run!(
                    "UPDATE blobs SET ref_count=ref_count+1 WHERE id=? AND ref_count>0",
                    blob
                ) != 1
                {
                    return Err(AppError::Conflict("原图已变更，请刷新".into()));
                }
                run!("INSERT INTO team_images(team_id,blob_id,added_by,title,added_at) VALUES(?,?,?,?,?)",t,blob,id,title,Utc::now().timestamp());
                bytes = bytes
                    .checked_add(get_i64(&item, "size")?)
                    .ok_or_else(|| AppError::bad_request("容量超限"))?;
                added += 1;
            }
            if added == 0 {
                return Ok(json!({"added":0}));
            }
            if run!("UPDATE teams SET used_bytes=used_bytes+? WHERE team_id=? AND used_bytes+?<=quota_bytes",bytes,t,bytes)!=1{
                return Err(AppError::QuotaExceeded{detail:"团队剩余额度不足".into()});
            }
            pixora_repo::repo::hooks::emit(db, &mut tx, "team.images_added", t).await?;
            format!("加入 {added} 张图片")
        }
        Action::Rename { blob_id, .. } | Action::Delete { blob_id } if edit => {
            let item=row!("SELECT i.added_by,b.size FROM team_images i JOIN blobs b ON b.id=i.blob_id WHERE i.team_id=? AND i.purge_at IS NULL AND i.blob_id=?",t,blob_id).ok_or_else(||AppError::not_found("团队图片"))?;
            if !manager && get_opt_i64(&item, "added_by")? != Some(id) {
                return Err(denied());
            }
            if let Action::Rename { title, .. } = a {
                let name = valid_name(&title, 255)?;
                run!(
                    "UPDATE team_images SET title=? WHERE team_id=? AND blob_id=?",
                    name,
                    t,
                    blob_id
                );
                format!("重命名图片 #{blob_id} 为 {name}")
            } else {
                let size = get_i64(&item, "size")?;
                run!(
                    "DELETE FROM team_images WHERE team_id=? AND blob_id=?",
                    t,
                    blob_id
                );
                run!(
                    "UPDATE blobs SET ref_count=ref_count-1 WHERE id=? AND ref_count>0",
                    blob_id
                );
                run!(
                    "UPDATE teams SET used_bytes=used_bytes-? WHERE team_id=?",
                    size,
                    t
                );
                format!("移除团队图片 #{blob_id}")
            }
        }
        _ => return Err(denied()),
    };
    event(db, &mut tx, t, id, &description).await?;
    tx.commit().await.map_err(RepoError::from)?;
    Ok(json!({"ok":true,"added":added}))
}

pub async fn content(
    State(s): State<StateRef>,
    Path((t, blob)): Path<(String, i64)>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
) -> Response {
    let id = session!(s, h, m, p);
    let result:Result<Response>=async{
        crate::direct::ensure_hotlink_allowed(&s,&h).await?;
        if !s.repo.db().exists("SELECT 1 FROM team_images i JOIN users u ON i.team_id=? AND i.purge_at IS NULL AND i.blob_id=? AND u.id=? LEFT JOIN team_members m ON i.team_id=m.team_id AND m.user_id=u.id WHERE m.pending=0 OR u.role='admin'",Args::new().text(t).int(blob).int(id)).await?{
            return Err(denied());
        }
        let blob=s.repo.find_blob_by_id(blob).await?.ok_or_else(||AppError::not_found("图片"))?;
        let reader=s.storage.open_object(&blob.storage_driver,blob.backend_id,&blob.storage_key).await?;
        use futures_util::TryStreamExt;
        let mut meter=s.traffic.transfer(pixora_core::traffic::Kind::Share);
        let stream=pixora_storage::local::into_stream(reader).inspect_ok(move |part|meter.add(part.len()));
        let mut response=Response::new(Body::from_stream(stream));
        crate::direct::apply_headers(&mut response,&blob.mime_type,&blob.sha256,blob.mime_type=="image/svg+xml",false,blob.size,false,None);
        response.headers_mut().insert(header::CACHE_CONTROL,HeaderValue::from_static("private, no-store"));
        Ok(response)
    }.await;
    result.unwrap_or_else(error_response)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum AccessChange {
    Apply { slots: i64, bytes: i64 },
    Allocate { user: i64, slots: i64, bytes: i64 },
    Close { ids: Vec<String> },
}
pub async fn access(State(s): State<StateRef>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let id = session!(s, h, m, p);
    finish::<Value>(async{
        let db=s.repo.db();
        let admin=s.repo.find_user_by_id(id).await?.ok_or_else(denied)?.is_admin();
        let mut users=vec![];
        let mut teams=vec![];
        let sql="SELECT id,email,nickname,team_slots,team_budget,team_requested,team_requested_bytes FROM users WHERE id=?";
        let sql=if admin{format!("{sql} OR team_slots>0 OR team_requested>0 ORDER BY team_requested DESC,id")}else{sql.into()};
        for r in db.fetch_all(&sql,Args::new().int(id)).await?{
            users.push(json!({"id":get_i64(&r,"id")?,"label":label(&r)?,"slots":get_i64(&r,"team_slots")?,"bytes":get_i64(&r,"team_budget")?,"requested":get_i64(&r,"team_requested")?,"requested_bytes":get_i64(&r,"team_requested_bytes")?}));
        }
        if admin{
            for r in db.fetch_all("SELECT t.team_id,t.name,t.used_bytes,t.quota_bytes,u.nickname,u.email FROM teams t JOIN users u ON u.id=t.owner_id ORDER BY t.name",Args::new()).await?{
                teams.push(json!({"id":get_str(&r,"team_id")?,"name":get_str(&r,"name")?,"owner":label(&r)?,"used":get_i64(&r,"used_bytes")?,"quota":get_i64(&r,"quota_bytes")?}));
            }
        }
        Ok(json!({"users":users,"teams":teams}))
    }.await)
}
pub async fn access_change(
    State(s): State<StateRef>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(a): Json<AccessChange>,
) -> Response {
    let id = session!(s, h, m, p);
    finish::<Value>(async{
        let db=s.repo.db();
        let admin=s.repo.find_user_by_id(id).await?.ok_or_else(denied)?.is_admin();
        let valid=|slots:i64,bytes:i64|(1..=1000).contains(&slots)&&(1..=9007199254740991).contains(&bytes);
        let meta=match a{
            AccessChange::Apply{slots,bytes} if valid(slots,bytes)=>{
                db.execute("UPDATE users SET team_requested=?,team_requested_bytes=? WHERE id=?",Args::new().int(slots).int(bytes).int(id)).await?;
                json!({"requested":slots,"bytes":bytes})
            }
            AccessChange::Allocate{user,slots,bytes} if admin&&(valid(slots,bytes)||(slots==0&&bytes==0))=>{
                let mut tx=db.pool().begin().await.map_err(RepoError::from)?;
                sqlx::query(&db.sql("UPDATE users SET team_slots=team_slots WHERE id=?")).bind(user).execute(&mut *tx).await.map_err(RepoError::from)?;
                let changed=sqlx::query(&db.sql("UPDATE users SET team_slots=?,team_budget=?,team_requested=0,team_requested_bytes=0 WHERE id=? AND (SELECT COUNT(*) FROM teams WHERE owner_id=?)<=? AND COALESCE((SELECT SUM(quota_bytes) FROM teams WHERE owner_id=?),0)<=?"))
                    .bind(slots).bind(bytes).bind(user).bind(user).bind(slots).bind(user).bind(bytes).execute(&mut *tx).await.map_err(RepoError::from)?;
                if changed.rows_affected()!=1{return Err(AppError::bad_request("请核实用户和已分配的团队数量、容量"))}
                tx.commit().await.map_err(RepoError::from)?;
                json!({"user":user,"slots":slots,"bytes":bytes})
            }
            AccessChange::Close{mut ids} if admin&&!ids.is_empty()&&ids.len()<=100=>{
                ids.sort();ids.dedup();
                let mut tx=db.pool().begin().await.map_err(RepoError::from)?;
                for team in &ids{s.repo.dissolve_team(&mut tx,team).await?}
                tx.commit().await.map_err(RepoError::from)?;
                s.kick_gc();
                json!({"closed":ids})
            }
            _=>return Err(AppError::forbidden("请检查管理权限和申请数量")),
        };
        s.audit_detail("team.access",Some(id),"teams",meta,None).await;
        Ok(json!({"ok":true}))
    }.await)
}

pub async fn expire(s: &AppState) -> Result<()> {
    let db = s.repo.db();
    let now = Utc::now().timestamp();
    for row in db.fetch_all("SELECT i.team_id,i.blob_id,b.size FROM team_images i JOIN blobs b ON b.id=i.blob_id WHERE i.purge_at<=? LIMIT 500",Args::new().int(now)).await? {
        let team=get_str(&row,"team_id")?;
        let blob=get_i64(&row,"blob_id")?;
        let mut tx=db.pool().begin().await.map_err(RepoError::from)?;
        let removed=sqlx::query(&db.sql("DELETE FROM team_images WHERE team_id=? AND blob_id=? AND purge_at<=?")).bind(&team).bind(blob).bind(now).execute(&mut *tx).await.map_err(RepoError::from)?;
        if removed.rows_affected()==1{
            sqlx::query(&db.sql("UPDATE teams SET used_bytes=used_bytes-? WHERE team_id=?")).bind(get_i64(&row,"size")?).bind(&team).execute(&mut *tx).await.map_err(RepoError::from)?;
            sqlx::query(&db.sql("UPDATE blobs SET ref_count=ref_count-1 WHERE id=? AND ref_count>0")).bind(blob).execute(&mut *tx).await.map_err(RepoError::from)?;
        }
        tx.commit().await.map_err(RepoError::from)?;
    }
    Ok(())
}
