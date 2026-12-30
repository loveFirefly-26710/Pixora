//! External API. Public reads never resolve cookies or tokens. Private calls
//! require a versioned bearer grant and always act as its owner.
use super::PeerAddr;
use crate::http::{error_response, finish, request_context};
use axum::{
    extract::{Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method},
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
    Extension, Json, Router,
};
use pixora_core::{
    images::{BatchAction, ImageItemPayload, ListQuery, Viewer},
    AppError, AppState, Result,
};
use pixora_repo::{
    model::{role, User},
    PageRequest,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};

pub const SCOPES: &[&str] = &[
    "v2:admin",
    "v2:read",
    "v2:upload",
    "v2:images:write",
    "v2:albums:write",
    "v2:trash",
    "v2:restore",
    "v2:publish",
];
type Db = Arc<AppState>;

pub fn router(state: Db) -> Router<Db> {
    let public = Router::new()
        .route("/images", get(public_images))
        .route("/images/{id}", get(public_detail))
        .route("/tags", get(tags))
        .route("/random", get(random)).route_layer(middleware::from_fn_with_state(state.clone(),check_origin));
    let private = Router::new()
        .route("/images", get(my_images).post(upload).layer(axum::extract::DefaultBodyLimit::max(crate::app::MAX_UPLOAD_BODY)))
        .route("/images/batch", patch(batch))
        .route("/images/recycling", get(recycling).patch(schedule))
        .route("/albums/{id}/parent", patch(album_parent))
        .route("/images/{id}", get(detail).patch(edit).delete(trash))
        .route("/images/{id}/visibility", patch(publish))
        .route("/albums", get(albums).post(create_album))
        .route("/albums/{id}", patch(rename).delete(delete_album))
        .route("/trash", get(deleted))
        .route("/trash/restore", post(restore))
        .route_layer(middleware::from_fn_with_state(state, authorize));
    Router::new()
        .nest("/public", public)
        .nest("/me", private)
        .fallback(|| async { error_response(AppError::not_found("接口")) })
}

#[derive(Clone)]
struct Grant {
    user: User,
    delegated_by: Option<User>,
    scopes: Vec<String>,
}
impl Grant {
    fn viewer(&self, scope: &str) -> Result<Viewer> {
        if !self.scopes.iter().any(|s| s == scope) {
            return Err(AppError::forbidden(format!("需要 {scope} 权限")));
        }
        Ok(Viewer::User(self.user.clone()))
    }
}

async fn check_origin(State(s):State<Db>,req:Request,next:Next)->Response{
    if let Err(e)=crate::direct::ensure_hotlink_allowed(&s,req.headers()).await{return error_response(e)}
    next.run(req).await
}
async fn grant(s: &AppState, h: &HeaderMap, m: &Method) -> Result<Grant> {
    let token = h
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
        .filter(|(scheme, t)| scheme.eq_ignore_ascii_case("Bearer") && !t.trim().is_empty())
        .ok_or(AppError::Unauthorized)?
        .1
        .trim();
    let (mut user, record) = s.authenticate_token(token).await?;
    if user.must_change_password
        || record.scopes.is_empty()
        || !record.scopes.iter().all(|v| SCOPES.contains(&v.as_str()))
    {
        return Err(AppError::forbidden("需要独立的图库令牌且账号可用"));
    }
    let mut delegated_by = None;
    // 跨账号操作必须同时具备管理员身份和显式授权。
    crate::direct::ensure_hotlink_allowed(s,h).await?;
    s.limits
        .enforce_api(&user, m == Method::GET || m == Method::HEAD, true)
        .await?;
    if let Some(raw)=h.get("x-pixora-owner"){
        if !user.is_admin()||!record.scopes.iter().any(|v|v=="v2:admin"){
            return Err(AppError::forbidden("需要管理员身份和全站管理授权"))
        }
        let uid=raw.to_str().map_err(|_|AppError::bad_request("无效用户编号"))?;
        let target=s.repo.find_user_by_uid(uid.strip_prefix("u_").unwrap_or(uid)).await?.ok_or_else(||AppError::not_found("目标用户"))?;
        s.audit_detail("api.owner",Some(user.id),uid,json!({"method":m.as_str()}),None).await;
        delegated_by = Some(user);
        user=target;
    }
    user.role=role::USER.into();
    Ok(Grant {
        user,
        delegated_by,
        scopes: record.scopes,
    })
}
async fn authorize(State(s): State<Db>, mut req: Request, next: Next) -> Response {
    let auth = match grant(&s, req.headers(), req.method()).await {
        Ok(a) => a,
        Err(e) => return error_response(e),
    };
    req.extensions_mut().insert(auth);
    let mut res = next.run(req).await;
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    res
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Paging {
    page: Option<i64>,
    limit: Option<i64>,
    tag: Option<String>,
}
impl Paging {
    fn query(self) -> Result<ListQuery> {
        let page = self.page.unwrap_or(1);
        let limit = self.limit.unwrap_or(24);
        if !(1..=1_000_000).contains(&page) || !(1..=50).contains(&limit) {
            return Err(AppError::bad_request(
                "page 范围 1–1000000，limit 范围 1–50",
            ));
        }
        Ok(ListQuery {
            page: Some(page),
            per_page: Some(limit),
            sort: Some("newest".into()),
            tag: self.tag,
            ..Default::default()
        })
    }
}
async fn plaza(s: &AppState) -> Result<Vec<i64>> {
    let site = s.settings.site(s.config.base_url.as_deref()).await?;
    if !site.plaza_public {
        return Err(AppError::not_found("公开图床"));
    }
    Ok(site.plaza_album_ids)
}
fn expose(p: ImageItemPayload) -> Value {
    json!({"id":p.id,"url":p.url,"thumb_url":p.thumb_url,"width":p.width,"height":p.height,"mime":p.mime,"tags":p.tags})
}
async fn public_query(s: &AppState, p: Paging, id: Option<i64>, random: bool) -> Result<Value> {
    let allowed = plaza(s).await?;
    let mut q = p.query()?;
    q.ids = id.map(|i| vec![i]);
    if random {
        q.sort = Some("shuffle".into());
        q.seed = chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default() as u64;
    }
    if random || id.is_some() {
        q.per_page = Some(1);
        q.page = Some(1)
    }
    let page = s
        .list_images_in_albums(&Viewer::Anonymous, &q, &allowed)
        .await?;
    let mut items = page.items.into_iter().map(expose);
    if random || id.is_some() {
        return items.next().ok_or_else(|| AppError::not_found("图片"));
    }
    Ok(
        json!({"total":page.total,"page":page.page,"limit":page.per_page,"items":items.collect::<Vec<_>>()}),
    )
}
async fn public_images(State(s): State<Db>, Query(p): Query<Paging>) -> Response {
    finish(public_query(&s, p, None, false).await)
}
async fn public_detail(State(s): State<Db>, Path(id): Path<i64>) -> Response {
    finish(public_query(&s, Paging::default(), Some(id), false).await)
}
async fn random(State(s): State<Db>, Query(p): Query<Paging>) -> Response {
    finish(public_query(&s, p, None, true).await)
}
async fn tags(State(s): State<Db>) -> Response {
    finish::<Value>(
        async {
            let allowed = plaza(&s).await?;
            let tags = s.repo.plaza_tags(100, &allowed).await?;
            Ok(json!(tags.into_iter().map(|t| t.name).collect::<Vec<_>>()))
        }
        .await,
    )
}

async fn my_images(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Query(p): Query<Paging>,
) -> Response {
    crate::http::finish_page(
        async { s.list_images(&a.viewer("v2:read")?, &p.query()?).await }.await,
    )
}
async fn detail(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
) -> Response {
    finish(
        async {
            let v = a.viewer("v2:read")?;
            let q = ListQuery {
                ids: Some(vec![id]),
                ..Default::default()
            };
            s.list_images(&v, &q)
                .await?
                .items
                .into_iter()
                .next()
                .ok_or_else(|| AppError::not_found("图片"))
        }
        .await,
    )
}
async fn upload(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    peer: PeerAddr,
    h: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    finish::<Value>(
        async {
            a.viewer("v2:upload")?;
            super::upload::ensure_upload_target(&a.user)?;
            super::upload::ensure_upload_terms(&s, a.delegated_by.as_ref().unwrap_or(&a.user)).await?;
            let ctx = request_context(&s, &h, peer.addr()).await;
            let out = super::upload::collect_upload(&s, &a.user, &mut multipart, &ctx, true)
                .await?
                .ok_or_else(|| AppError::bad_request("缺少 file 文件"))?;
            Ok(json!({"id":out.image_id,"url":out.url,"thumb_url":out.thumb_url,"size":out.size}))
        }
        .await,
    )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    #[serde(alias = "title")]
    name: Option<String>,
    tags: Option<Vec<String>>,
    album_id: Option<i64>,
}
async fn edit(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
    Json(b): Json<Edit>,
) -> Response {
    finish::<Value>(
        async {
            let v = a.viewer("v2:images:write")?;
            if b.name.is_none() && b.tags.is_none() && b.album_id.is_none() {
                return Err(AppError::bad_request("缺少修改字段"));
            }
            s.update_image(&v, id, b.name.map(Some), None, b.album_id.map(Some), b.tags)
                .await?;
            Ok(json!({"id":id}))
        }
        .await,
    )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Visibility {
    visibility: String,
}
async fn publish(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
    Json(b): Json<Visibility>,
) -> Response {
    finish::<Value>(
        async {
            let v = a.viewer("v2:publish")?;
            if !matches!(b.visibility.as_str(), "public" | "private") {
                return Err(AppError::bad_request("visibility 仅支持 public / private"));
            }
            s.update_image(&v, id, None, Some(b.visibility), None, None)
                .await?;
            Ok(json!({"id":id}))
        }
        .await,
    )
}
async fn trash(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
) -> Response {
    finish::<Value>(
        async {
            s.delete_image(&a.viewer("v2:trash")?, id).await?;
            Ok(json!({"trashed":id}))
        }
        .await,
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    ids: Vec<i64>,
    album_id: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Restore {
    ids: Vec<i64>,
}
pub(super) async fn validate_ids(
    s: &AppState,
    owner: i64,
    ids: &[i64],
    deleted: bool,
) -> Result<()> {
    if !(1..=100).contains(&ids.len()) || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(AppError::bad_request("需要 1–100 个不重复的图片 ID"));
    }
    for &id in ids {
        if !s
            .repo
            .find_image(id)
            .await?
            .is_some_and(|img| img.owner_id == owner && img.deleted_at.is_some() == deleted)
        {
            return Err(AppError::not_found("图片"));
        }
    }
    Ok(())
}
async fn batch(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Json(b): Json<Move>,
) -> Response {
    finish::<Value>(
        async {
            let v = a.viewer("v2:images:write")?;
            validate_ids(&s, a.user.id, &b.ids, false).await?;
            let n = s
                .batch_images(
                    &v,
                    BatchAction::Move,
                    &b.ids,
                    None,
                    None,
                    Some(b.album_id),
                    None,
                    None,
                )
                .await?;
            Ok(json!({"updated":n}))
        }
        .await,
    )
}
async fn restore(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Json(b): Json<Restore>,
) -> Response {
    finish::<Value>(
        async {
            let v = a.viewer("v2:restore")?;
            validate_ids(&s, a.user.id, &b.ids, true).await?;
            Ok(json!({"restored":s.restore_images(&v,&b.ids).await?}))
        }
        .await,
    )
}
async fn deleted(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Query(p): Query<Paging>,
) -> Response {
    finish::<Value>(
        async {
            let v = a.viewer("v2:read")?;
            let q = p.query()?;
            let (items, total, _) = s
                .deleted_images(&v, None, PageRequest::new(q.page, q.per_page, 24, 50))
                .await?;
            Ok(json!({"items":items,"total":total}))
        }
        .await,
    )
}
async fn albums(State(s): State<Db>, Extension(a): Extension<Grant>) -> Response {
    finish(async { s.albums_payload(&a.viewer("v2:read")?, None).await }.await)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Album {
    name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAlbum {
    name: String,
    parent_id: Option<i64>,
}

async fn create_album(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Json(b): Json<NewAlbum>,
) -> Response {
    finish(
        async {
            s.create_album_in(
                &a.viewer("v2:albums:write")?,
                &b.name,
                None,
                None,
                Some("private"),
                b.parent_id,
            )
            .await
        }
        .await,
    )
}
async fn rename(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
    Json(b): Json<Album>,
) -> Response {
    finish::<Value>(
        async {
            s.update_album(
                &a.viewer("v2:albums:write")?,
                id,
                Some(&b.name),
                None,
                None,
                None,
                None,
            )
            .await?;
            Ok(json!({"id":id}))
        }
        .await,
    )
}
async fn delete_album(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
) -> Response {
    finish::<Value>(
        async {
            a.viewer("v2:albums:write")?;
            let album = s
                .repo
                .find_album_by_id(id)
                .await?
                .filter(|x| x.owner_id == a.user.id && !x.is_deleted())
                .ok_or_else(|| AppError::not_found("相册"))?;
            if !s.repo.trash_empty_album(a.user.id, album.id).await? {
                return Err(AppError::Conflict(
                    "仅允许删除非默认空相册，回收站内也不能有该相册的图片".into(),
                ));
            }
            Ok(json!({"removed":id}))
        }
        .await,
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Parent {
    pub parent_id: i64,
}

async fn album_parent(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Path(id): Path<i64>,
    Json(b): Json<Parent>,
) -> Response {
    finish(
        async {
            a.viewer("v2:albums:write")?;
            s.move_album_under(a.user.id, id, b.parent_id).await
        }
        .await,
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Schedule {
    pub ids: Vec<i64>,
    pub hours: i64,
}

async fn recycling(State(s): State<Db>, Extension(a): Extension<Grant>) -> Response {
    finish(
        async {
            a.viewer("v2:read")?;
            s.recycling_list(a.user.id).await
        }
        .await,
    )
}

async fn schedule(
    State(s): State<Db>,
    Extension(a): Extension<Grant>,
    Json(b): Json<Schedule>,
) -> Response {
    finish(
        async {
            a.viewer("v2:trash")?;
            s.schedule_recycling(a.user.id, &b.ids, b.hours).await
        }
        .await,
    )
}
