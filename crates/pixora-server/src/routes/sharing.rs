//! Session-owned favorites and revocable, time-limited photo sets.
use super::PeerAddr;
use crate::http::{error_response, finish, request_context};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, Method},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use pixora_core::{AppError, AppState, Result};
use pixora_crypto::token::{new_numeric_code, new_reset_token, token_hash};
use pixora_repo::{
    model::{get_i64, get_str},
    Args,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

type Db = Arc<AppState>;

pub(super) fn share_response(result: Result<Value>) -> Response {
    let mut response = finish(result);
    response.headers_mut().insert(
        header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"),
    );
    response
}
pub(super) async fn owner(
    s: &Db,
    h: &HeaderMap,
    m: &Method,
    p: PeerAddr,
) -> std::result::Result<i64, Response> {
    let ctx = request_context(s, h, p.addr()).await;
    let auth = super::require_user(s, h, ctx.ip.as_deref(), m).await?;
    if auth.via_token {
        return Err(error_response(AppError::forbidden("请通过站内账号管理")));
    }
    Ok(auth.user.id)
}
#[derive(Deserialize)]
pub struct Create {
    title: String,
    #[serde(default)]
    project: String,
    #[serde(default)]
    remind_minutes: i64,
    #[serde(default)]
    ids: Vec<i64>,
    album_id: Option<i64>,
    #[serde(default)]
    max_views: i64,
    hours: i64,
    protected: bool,
    pin: Option<String>,
}

#[derive(Deserialize)]
pub struct Protection {
    protected: bool,
    pin: Option<String>,
}

fn choose_pin(protected: bool, pin: Option<String>) -> Result<String> {
    match (protected, pin) {
        (false, None) => Ok(String::new()),
        (false, Some(_)) => Err(AppError::bad_request("自定义提取码需要启用提取码保护")),
        (true, None) => Ok(new_numeric_code(10)?),
        (true, Some(value)) if (4..=16).contains(&value.len())
            && value.bytes().all(|c| c.is_ascii_alphanumeric()) => Ok(value),
        _ => Err(AppError::bad_request("提取码限 4–16 位英文字母或数字，区分大小写")),
    }
}

// A PIN can only be requested explicitly by the owner of a live link. Keep
// it out of list responses, query strings, audit records and access tickets.
fn encrypt_pin(s:&AppState,code:&str,pin:&str)->Result<Option<String>> {
    if pin.is_empty(){return Ok(None)}
    Ok(s.config.master_key.as_ref().map(|k|k.encrypt_str(&format!("share-pin:{code}:{pin}"))).transpose()?)
}

pub async fn reveal_pin(State(s):State<Db>,h:HeaderMap,m:Method,p:PeerAddr,Path(code):Path<String>)->Response{
    let uid=match owner(&s,&h,&m,p).await{Ok(id)=>id,Err(e)=>return e};
    share_response(async {
        let row=s.repo.db().fetch_optional(
            "SELECT pin_cipher,link_cipher,access_hash FROM photo_shares WHERE code=? AND owner_id=? AND stopped=0 AND expires_at>? AND (max_views=0 OR views<max_views)",
            Args::new().text(&code).int(uid).int(Utc::now().timestamp())
        ).await?.ok_or_else(||AppError::not_found("分享"))?;
        let Some(cipher)=pixora_repo::get_opt_str(&row,"pin_cipher")? else{
            return Ok(json!({"pin":null}));
        };
        let key=s.config.require_master_key()?;
        let secret=key.decrypt_str(&get_str(&row,"link_cipher")?)?;
        let plaintext=key.decrypt_str(&cipher)?;
        let pin=plaintext.strip_prefix(&format!("share-pin:{code}:"))
            .filter(|_|token_hash(&secret)==code)
            .ok_or_else(||AppError::not_found("提取码"))?;
        if token_hash(&format!("{secret}:{pin}"))!=get_str(&row,"access_hash")?{return Err(AppError::not_found("提取码"))}
        Ok(json!({"pin":pin}))
    }.await)
}

// A reset keeps the URL, expiry and view count. Revoke outstanding visit tickets
// in the same transaction, even if the owner later switches back to the old PIN.
pub async fn change_pin(
    State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr,
    Path(code): Path<String>, Json(body): Json<Protection>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(async {
        if s.group_for(uid).await?.is_some_and(|g| !g.policy.allow_share) {
            return Err(AppError::forbidden("所在用户组未开放分享"));
        }
        let pin = choose_pin(body.protected, body.pin)?;
        let db = s.repo.db();
        let row = db.fetch_optional(
            "SELECT link_cipher,access_hash FROM photo_shares WHERE code=? AND owner_id=? AND stopped=0",
            Args::new().text(&code).int(uid),
        ).await?.ok_or_else(|| AppError::not_found("分享"))?;
        let secret = pixora_repo::get_opt_str(&row, "link_cipher")?
            .and_then(|v| s.config.master_key.as_ref()?.decrypt_str(&v).ok())
            .filter(|v| token_hash(v) == code)
            .ok_or_else(|| AppError::Conflict("原链接不可读取，请重新生成链接".into()))?;
        let prev = get_str(&row, "access_hash")?;
        let next = token_hash(&format!("{secret}:{pin}"));
        if prev == next {
            return Err(AppError::bad_request("提取码设置没有变化"));
        }
        let mut tx = db.pool().begin().await.map_err(pixora_repo::RepoError::from)?;
        let result = sqlx::query(&db.sql(
            "UPDATE photo_shares SET access_hash=?,pin_cipher=? WHERE code=? AND owner_id=? AND stopped=0 AND expires_at>? AND (max_views=0 OR views<max_views) AND access_hash=?"
        )).bind(next).bind(encrypt_pin(&s,&code,&pin)?).bind(&code).bind(uid).bind(Utc::now().timestamp()).bind(prev)
            .execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        if result.rows_affected() != 1 {
            return Err(AppError::Conflict("分享已变更或失效，请刷新后重试".into()));
        }
        sqlx::query(&db.sql("DELETE FROM share_visits WHERE share_code=?"))
            .bind(&code).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        tx.commit().await.map_err(pixora_repo::RepoError::from)?;
        Ok(json!({"pin":pin}))
    }.await)
}

pub async fn create(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Create>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(async{
        if s.group_for(uid).await?.is_some_and(|g| !g.policy.allow_share) {return Err(AppError::forbidden("所在用户组未开放新建分享"));}
        if !(0..=720).contains(&b.hours)||b.title.trim().is_empty()||b.title.chars().count()>80{return Err(AppError::bad_request("标题限 1–80 字，有效期 1–720 小时或长期有效"))}
        if !(0..=10000).contains(&b.max_views) {return Err(AppError::bad_request("打开次数限 0–10000"));}
        let pin = choose_pin(b.protected, b.pin)?;
        let ids = if let Some(album) = b.album_id {
            if !b.ids.is_empty() || album<=0 {return Err(AppError::bad_request("请选择相册或图片其中一种"));}
            let rows = s.repo.db().fetch_all(
                "SELECT i.id FROM images i JOIN albums a ON a.id=i.album_id WHERE i.taken_down=0 AND i.owner_id=? AND a.owner_id=? AND a.id=? AND i.deleted_at IS NULL AND a.deleted_at IS NULL ORDER BY i.id DESC LIMIT 1001",
                Args::new().int(uid).int(uid).int(album)).await?;
            if rows.is_empty(){return Err(AppError::not_found("相册为空或不可用"));}
            if rows.len()>1000{return Err(AppError::bad_request("相册分享最多支持 1000 张图片，请分批分享"));}
            let mut ids = Vec::new();
            for row in rows {ids.push(get_i64(&row,"id")?);}
            ids
        } else {
            super::v2::validate_ids(&s,uid,&b.ids,false).await?;
            b.ids
        };
        for chunk in ids.chunks(400){
            let marks=vec!["?";chunk.len()].join(",");
            let mut args=Args::new().int(uid);
            for &id in chunk{args=args.int(id)}
            if s.repo.db().exists(&format!("SELECT 1 FROM images WHERE owner_id=? AND taken_down=1 AND id IN ({marks})"),args).await?{return Err(AppError::forbidden("已下架的图片不能分享"))}
        }
        let secret=new_reset_token().map_err(|_|AppError::internal("生成分享链接失败"))?;
        let code=token_hash(&secret);
        let expires=if b.hours==0{253402300799}else{Utc::now().timestamp()+b.hours*3600};
        let project=super::share_management::check_options(&b.project,b.remind_minutes,expires)?;
        let cipher=s.config.master_key.as_ref().map(|k|k.encrypt_str(&secret)).transpose()?;
        s.repo.db().execute("INSERT INTO photo_shares(code,owner_id,title,image_ids,access_hash,expires_at,album_id,max_views,link_cipher,project,remind_minutes,pin_cipher) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        Args::new().text(&code).int(uid).text(b.title.trim()).text(json!(ids).to_string()).text(token_hash(&format!("{secret}:{pin}"))).int(expires).int(b.album_id.unwrap_or(0)).int(b.max_views).opt_text(cipher).text(project).int(b.remind_minutes).opt_text(encrypt_pin(&s,&code,&pin)?)).await?;
        Ok(json!({"secret":secret,"pin":pin,"expires_at":expires}))
    }.await)
}
pub async fn revoke(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path(code): Path<String>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    share_response(super::share_management::stop_one(&s,uid,code).await)
}

struct Access {
    code: String,
    uid: i64,
    title: String,
    ids: Vec<i64>,
    album: i64,
    limited: bool,
    access_hash: String,
}

// HEAD only identifies the entry form for holders of the random URL. It
// never returns a title, PIN, image list or ticket, and never consumes a view.
pub async fn inspect(State(s): State<Db>, h: HeaderMap) -> Response {
    let mut response = axum::http::StatusCode::NOT_FOUND;
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    let Some(secret) = h.get("x-pixora-share").and_then(|v| v.to_str().ok()) else {
        return (response,headers).into_response();
    };
    match s.repo.db().fetch_optional(
        "SELECT access_hash,max_views FROM photo_shares WHERE code=? AND stopped=0 AND expires_at>? AND (max_views=0 OR views<max_views)",
        Args::new().text(token_hash(secret)).int(Utc::now().timestamp())
    ).await {
        Ok(Some(row)) => {
            if let (Ok(hash), Ok(limit)) = (get_str(&row, "access_hash"), get_i64(&row, "max_views")) {
                let protected = hash != token_hash(&format!("{secret}:"));
                headers.insert("x-pixora-protected", HeaderValue::from_static(if protected {"1"} else {"0"}));
                headers.insert("x-pixora-limited", HeaderValue::from_static(if limit > 0 {"1"} else {"0"}));
                response = axum::http::StatusCode::NO_CONTENT;
            }
        }
        Ok(None) => (),
        Err(_) => response = axum::http::StatusCode::SERVICE_UNAVAILABLE,
    }
    (response,headers).into_response()
}

async fn access(s: &AppState, h: &HeaderMap, peer: PeerAddr) -> Result<Access> {
    let key = h
        .get("x-pixora-share")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let (secret, _) = key
        .split_once(':')
        .ok_or_else(|| AppError::not_found("分享"))?;
    let code = token_hash(secret);
    // The list and media endpoints must share the same failure budget.
    // Never write the link, PIN or request header into rate counters.
    let ctx = request_context(s, h, peer.addr()).await;
    let subject = token_hash(&format!("{}:{code}",ctx.ip.as_deref().unwrap_or("unknown")));
    let now = Utc::now().timestamp();
    let start = chrono::DateTime::from_timestamp(now - now % 300, 0).unwrap_or_default();
    if s.repo.read_counter("ip", &subject, "share_failure", start).await? >= 8 {
        return Err(AppError::RateLimited {
            retry_after: (300 - now % 300) as u64,
            detail: "尝试次数过多，请稍后重试".into(),
        });
    }
    let access_hash = token_hash(key);
    let row = s.repo.db().fetch_optional(
        "SELECT owner_id,title,image_ids,album_id,max_views FROM photo_shares WHERE code=? AND stopped=0 AND access_hash=? AND expires_at>?",
        Args::new().text(&code).text(&access_hash).int(now),
    ).await?;
    let Some(row) = row else {
        // Avoid allocating a persistent counter for arbitrary nonexistent URLs.
        if s.repo.db().exists(
            "SELECT 1 FROM photo_shares WHERE code=? AND stopped=0 AND expires_at>?",
            Args::new().text(&code).int(now)
        ).await? {
            s.repo.bump_counter("ip", &subject, "share_failure", start, 1, 0).await?;
        }
        return Err(AppError::not_found("分享已失效或提取码错误"));
    };
    let uid = get_i64(&row, "owner_id")?;
    if !s
        .repo
        .find_user_by_id(uid)
        .await?
        .is_some_and(|u| u.is_active())
    {
        return Err(AppError::not_found("分享"));
    }
    let album = get_i64(&row, "album_id")?;
    if album != 0
        && !s
            .repo
            .find_album_by_id(album)
            .await?
            .is_some_and(|a| a.owner_id == uid && a.deleted_at.is_none())
    {
        return Err(AppError::not_found("相册"));
    }
    Ok(Access {
        access_hash,
        code,
        uid,
        album,
        title: get_str(&row, "title")?,
        ids: serde_json::from_str(&get_str(&row, "image_ids")?).unwrap_or_default(),
        limited: get_i64(&row, "max_views")? > 0,
    })
}
pub async fn open(State(s): State<Db>, h: HeaderMap, peer: PeerAddr) -> Response {
    let mut response = finish::<Value>(
        async {
            let a = access(&s, &h, peer).await?;
            let mut live = std::collections::HashSet::new();
            for chunk in a.ids.chunks(400) {
                let placeholders=vec!["?";chunk.len()].join(",");
                let sql=format!("SELECT id FROM images WHERE owner_id=? AND taken_down=0 AND deleted_at IS NULL AND (?=0 OR album_id=?) AND id IN ({placeholders})");
                let mut args=Args::new().int(a.uid).int(a.album).int(a.album);
                for id in chunk { args=args.int(*id); }
                for row in s.repo.db().fetch_all(&sql,args).await? {live.insert(get_i64(&row,"id")?);}
            }
            let ids:Vec<_>=a.ids.into_iter().filter(|id|live.contains(id)).collect();
            if ids.is_empty() { return Err(AppError::not_found("分享内容不可用")); }
            let ticket = if a.limited {
                Some(new_reset_token().map_err(|_|AppError::internal("创建访问凭证失败"))?)
            } else {None};
            let hash = ticket.as_ref().map(|v|token_hash(v));
            if !s.repo.claim_share_visit(&a.code,&a.access_hash,Utc::now().timestamp(),hash.as_deref()).await? {
                return Err(AppError::not_found("分享已失效或次数已用完"));
            }
            Ok(json!({"title":a.title,"ids":ids,"ticket":ticket}))
        }
        .await,
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}
pub async fn content(State(s): State<Db>, Path(id): Path<i64>, h: HeaderMap, peer: PeerAddr) -> Response {
    let result: Result<Response> = async {
        let a = access(&s, &h, peer).await?;
            if s.repo.db().exists("SELECT 1 FROM images WHERE id=? AND taken_down=1",Args::new().int(id)).await?{return Err(AppError::not_found("图片"))}
        if a.limited {
            let ticket=h.get("x-pixora-visit").and_then(|v|v.to_str().ok()).ok_or_else(||AppError::not_found("访问凭证"))?;
            if s.repo.db().fetch_optional("SELECT ticket FROM share_visits WHERE ticket=? AND share_code=? AND expires_at>?",Args::new().text(token_hash(ticket)).text(&a.code).int(Utc::now().timestamp())).await?.is_none(){
                return Err(AppError::not_found("访问凭证已失效"));
            }
        }
        if !a.ids.contains(&id) {
            return Err(AppError::not_found("图片"));
        }
        let image = s
            .repo
            .find_image(id)
            .await?
            .filter(|i| i.owner_id == a.uid && i.deleted_at.is_none() && (a.album==0 || i.album_id==Some(a.album)))
            .ok_or_else(|| AppError::not_found("图片"))?;
        // Share previews must go through the same authorization as originals.
        let preview = match (h.get("x-pixora-preview"), image.thumb_blob_id) {
            (Some(value), Some(id)) if value == "1" => s.repo.find_blob_by_id(id).await?,
            _ => None,
        };
        let blob = match preview {
            Some(thumb) => thumb,
            None => s.repo.find_blob_by_id(image.blob_id).await?
                .ok_or_else(|| AppError::not_found("图片"))?,
        };
        let reader = s
            .storage
            .open_object(&blob.storage_driver, blob.backend_id, &blob.storage_key)
            .await?;
        use futures_util::TryStreamExt;
        let mut meter = s.traffic.transfer(pixora_core::traffic::Kind::Share);
        let stream = pixora_storage::local::into_stream(reader)
            .inspect_ok(move |part| meter.add(part.len()));
        let mut response = Response::new(Body::from_stream(stream));
        crate::direct::apply_headers(
            &mut response,
            &blob.mime_type,
            &blob.sha256,
            blob.mime_type == "image/svg+xml",
            false,
            blob.size,
            false,
            None,
        );
        if blob.id != image.blob_id {
            response.headers_mut().insert("x-pixora-preview", HeaderValue::from_static("1"));
        }
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        Ok(response)
    }
    .await;
    result.unwrap_or_else(error_response)
}

pub async fn favorites(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    finish::<Value>(async{
        let rows=s.repo.db().fetch_all("SELECT f.image_id FROM favorite_images f JOIN images i ON f.image_id=i.id WHERE f.owner_id=? AND i.owner_id=? AND i.deleted_at IS NULL ORDER BY f.created_at DESC,f.image_id DESC",Args::new().int(uid).int(uid)).await?;
        let mut ids=vec![];
        for row in rows{ids.push(get_i64(&row,"image_id")?)}
        Ok(json!(ids))
    }.await)
}
pub async fn favorite(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Path(id): Path<i64>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    finish::<Value>(async{
        if m==Method::PUT{
            super::v2::validate_ids(&s,uid,&[id],false).await?;
            let exists=s.repo.db().fetch_optional("SELECT image_id FROM favorite_images WHERE owner_id=? AND image_id=?",Args::new().int(uid).int(id)).await?;
            if exists.is_none(){s.repo.db().execute("INSERT INTO favorite_images(owner_id,image_id,created_at) VALUES(?,?,?)",Args::new().int(uid).int(id).int(Utc::now().timestamp())).await?;}
        }else{s.repo.db().execute("DELETE FROM favorite_images WHERE owner_id=? AND image_id=?",Args::new().int(uid).int(id)).await?;}
        Ok(json!({"ok":true}))
    }.await)
}

type Filters = std::collections::HashMap<String, String>;

#[derive(Deserialize)]
pub struct SmartAlbum {
    name: String,
    filters: Filters,
}

pub async fn smart(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    axum::extract::Query(q): axum::extract::Query<Filters>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let result: Result<Value> = async {
        let db = s.repo.db();
        if m == Method::DELETE {
            let name = q
                .get("name")
                .ok_or_else(|| AppError::bad_request("缺少名称"))?;
            let n = db
                .execute(
                    "DELETE FROM smart_albums WHERE owner_id=? AND name=?",
                    Args::new().int(uid).text(name),
                )
                .await?;
            if n == 0 {
                return Err(AppError::not_found("智能相册"));
            }
            return Ok(json!({"ok":true}));
        }
        let rows = db
            .fetch_all(
                "SELECT name,filters FROM smart_albums WHERE owner_id=? ORDER BY name",
                Args::new().int(uid),
            )
            .await?;
        let mut data = Vec::new();
        for row in rows {
            let filters = serde_json::from_str::<Filters>(&get_str(&row, "filters")?)
                .map_err(|_| AppError::internal("智能相册条件读取失败"))?;
            data.push(json!({"name":get_str(&row,"name")?, "filters":filters}));
        }
        Ok(json!(data))
    }
    .await;
    finish(result)
}

pub async fn smart_save(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<SmartAlbum>,
) -> Response {
    let uid = match owner(&s, &h, &m, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let result: Result<Value> = async {
        let name = b.name.trim();
        if name.is_empty()
            || name.chars().count() > 40
            || b.filters.iter().any(|(k, v)| {
                !matches!(
                    k.as_str(),
                    "visibility"
                        | "mime"
                        | "orientation"
                        | "min_bytes"
                        | "max_bytes"
                        | "q"
                        | "tag"
                        | "sort"
                        | "favorites"
                ) || v.chars().count() > 120
            })
        {
            return Err(AppError::bad_request("请检查智能相册名称与条件"));
        }
        super::catalog::library_filter(&b.filters)?;
        let db = s.repo.db();
        if db
            .fetch_optional(
                "SELECT name FROM smart_albums WHERE owner_id=? AND name=?",
                Args::new().int(uid).text(name),
            )
            .await?
            .is_some()
        {
            return Err(AppError::bad_request("同名智能相册已存在"));
        }
        if db
            .count(
                "SELECT COUNT(*) AS total FROM smart_albums WHERE owner_id=?",
                Args::new().int(uid),
            )
            .await?
            >= 60
        {
            return Err(AppError::bad_request("每个账号最多保存 60 个智能相册"));
        }
        db.execute(
            "INSERT INTO smart_albums(owner_id,name,filters) VALUES(?,?,?)",
            Args::new()
                .int(uid)
                .text(name)
                .text(json!(b.filters).to_string()),
        )
        .await?;
        Ok(json!({"ok":true}))
    }
    .await;
    finish(result)
}

pub async fn renew(State(s):State<Db>,h:HeaderMap,m:Method,p:PeerAddr,Path(code):Path<String>)->Response{
    let uid=match owner(&s,&h,&m,p).await{Ok(v)=>v,Err(e)=>return e};
    share_response(async{
        if s.group_for(uid).await?.is_some_and(|g|!g.policy.allow_share){return Err(AppError::forbidden("所在用户组未开放分享"))}
        let secret=new_reset_token()?;
        let pin=new_numeric_code(10)?;
        let cipher=s.config.require_master_key()?.encrypt_str(&secret)?;
        let db=s.repo.db();
        let mut tx=db.pool().begin().await.map_err(pixora_repo::RepoError::from)?;
        let changed=sqlx::query(&db.sql("UPDATE photo_shares SET stopped=1 WHERE code=? AND owner_id=? AND stopped=0 AND link_cipher IS NULL AND expires_at>? AND (max_views=0 OR views<max_views)"))
            .bind(&code).bind(uid).bind(Utc::now().timestamp()).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        if changed.rows_affected()!=1{return Err(AppError::Conflict("该分享无法换链".into()))}
        sqlx::query(&db.sql("INSERT INTO photo_shares(code,owner_id,title,image_ids,access_hash,expires_at,views,album_id,max_views,link_cipher,project,remind_minutes,pin_cipher) SELECT ?,owner_id,title,image_ids,?,expires_at,views,album_id,max_views,?,project,remind_minutes,? FROM photo_shares WHERE code=? AND owner_id=?"))
          .bind(token_hash(&secret)).bind(token_hash(&format!("{secret}:{pin}"))).bind(cipher).bind(encrypt_pin(&s,&token_hash(&secret),&pin)?).bind(&code).bind(uid).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        sqlx::query(&db.sql("DELETE FROM photo_shares WHERE code=? AND owner_id=? AND stopped=1")).bind(&code).bind(uid)
            .execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        tx.commit().await.map_err(pixora_repo::RepoError::from)?;
        Ok(json!({"secret":secret,"pin":pin}))
    }.await)
}
#[derive(Deserialize)]
pub struct Stars{ids:Vec<i64>,selected:bool}
pub async fn batch_favorite(State(s):State<Db>,h:HeaderMap,m:Method,p:PeerAddr,Json(b):Json<Stars>)->Response{
    let uid=match owner(&s,&h,&m,p).await{Ok(v)=>v,Err(e)=>return e};
    finish::<Value>(async{
        if !(1..=10000).contains(&b.ids.len()){return Err(AppError::bad_request("每次请选择 1–10000 张图片"))}
        let db=s.repo.db();
        let mut tx=db.pool().begin().await.map_err(pixora_repo::RepoError::from)?;
        sqlx::query(&db.sql("UPDATE users SET nickname=nickname WHERE id=?")).bind(uid).execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        for ids in b.ids.chunks(400){
            let marks=vec!["?";ids.len()].join(",");
            let stmt=db.sql(&format!("SELECT COUNT(*) AS total FROM images WHERE owner_id=? AND deleted_at IS NULL AND id IN ({marks})"));
            let mut q=sqlx::query(&stmt).bind(uid);
            for &id in ids{q=q.bind(id)}
            let row=q.fetch_one(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
            if get_i64(&row,"total")?!=ids.len() as i64{return Err(AppError::not_found("图片不存在或无权操作"))}
            let stmt=db.sql(&if b.selected{format!("INSERT INTO favorite_images(owner_id,image_id,created_at) SELECT i.owner_id,i.id,{} FROM images i WHERE i.owner_id=? AND i.deleted_at IS NULL AND i.id IN ({marks}) AND NOT EXISTS(SELECT 1 FROM favorite_images f WHERE f.image_id=i.id AND f.owner_id=i.owner_id)",Utc::now().timestamp())}else{format!("DELETE FROM favorite_images WHERE owner_id=? AND image_id IN ({marks})")});
            let mut q=sqlx::query(&stmt).bind(uid);
            for &id in ids{q=q.bind(id)}
            q.execute(&mut *tx).await.map_err(pixora_repo::RepoError::from)?;
        }
        tx.commit().await.map_err(pixora_repo::RepoError::from)?;
        Ok(json!({"ok":true}))
    }.await)
}
