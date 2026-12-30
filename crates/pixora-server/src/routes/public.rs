//! 公开端点：站点信息、广场、条款、健康检查。
//!
//! 这一组的共同点是**未登录也要能用**：导航栏、登录页、注册页、直链前缀
//! 都靠 `/site` 渲染，广场与条款页是未注册用户的入口。所以这里一律走
//! `authenticate_optional`——带着有效会话时能给出「当前用户视角」的字段
//! （比如 `terms.required`），不带会话时给游客视角，但**绝不因为没登录就报错**。
//!
//! 唯一的例外是 `POST /terms/consent`：同意条款是「记录在案」的动作，
//! 没有账号就无处可记，所以它必须登录。

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pixora_core::AppError;
use pixora_core::AppState;
use pixora_repo::model::TermsVersion;
use pixora_repo::repo::images::RandomFilter;

use crate::http::{
    error_response, finish, finish_page, parse_i64, parse_str, request_context, rfc3339,
    Authenticated,
};

use super::{field_i64, PeerAddr};

/// Use the same current public selection for preview and display. Check both
/// album and image visibility even if a public image remains in a private album.
pub(super) async fn avatar_album_urls(state: &AppState, id: i64) -> pixora_core::Result<Vec<String>> {
    let rows = state.repo.db().fetch_all(
        "SELECT b.sha256,b.ext FROM images i JOIN albums a ON i.album_id=a.id AND i.owner_id=a.owner_id
         JOIN users u ON u.id=a.owner_id JOIN blobs b ON b.id=i.blob_id
         WHERE a.id=? AND a.visibility='public' AND a.deleted_at IS NULL AND u.status='active'
         AND i.visibility='public' AND i.deleted_at IS NULL AND i.taken_down=0
         ORDER BY i.id DESC LIMIT 40",
        pixora_repo::Args::new().int(id)
    ).await?;
    let mut urls = Vec::with_capacity(rows.len());
    let root = state.direct_root().await;
    for r in rows {
        let url = AppState::image_url(&root, &pixora_repo::get_str(&r, "sha256")?, &pixora_repo::get_str(&r, "ext")?, true);
        if !urls.contains(&url) { urls.push(url); }
    }
    Ok(urls)
}

/// `GET /api/v1/site` — 公开。
///
/// 一次给全「渲染首屏需要知道的一切」：站点名、直链前缀、注册开关、
/// 上传限制、缩略图策略、条款状态。把这些拆成多个端点会让首屏多几个往返，
/// 而且站点名这类字段会在两次请求之间被管理员改掉，出现半新半旧的页面。
pub async fn site(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: PeerAddr,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    // 未登录是正常路径，不是错误；只有「带着坏凭据」才报错
    let auth = match crate::http::authenticate_optional(&state, &headers, rectx.ip.as_deref()).await
    {
        Ok(auth) => auth,
        Err(err) => return crate::http::error_response(err),
    };

    // 访客没有会话，也就没有会话下发的 CSRF 令牌。浏览计数等
    // 匿名写操作都要双提交，所以每次访客拿站点信息时都补一枚——它本身
    // 不授权任何东西，只是「同一个浏览器」的凭据。
    let csrf_cookie = match &auth {
        None if crate::http::cookie_value(&headers, crate::http::CSRF_COOKIE).is_none() => {
            pixora_crypto::token::new_csrf_token()
                .ok()
                .map(|token| crate::http::csrf_cookie(&state, &token))
        }
        _ => None,
    };

    let site = match state.settings.site(state.config.base_url.as_deref()).await {
        Ok(site) => site,
        Err(err) => return crate::http::error_response(err),
    };
    let upload = match state.settings.upload().await {
        Ok(upload) => upload,
        Err(err) => return crate::http::error_response(err),
    };
    let mail = match state.settings.mail().await {
        Ok(mail) => mail,
        Err(err) => return crate::http::error_response(err),
    };
    let (registration_open, registration_closed_reason) = match state.register_open().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };
    let installed = state.settings.is_installed().await.unwrap_or(false);
    // 背景图可能是上传进库的那张：这里统一翻译成可访问的地址
    let background = match state.settings.background_public_url().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };
    // 站点默认头像：没设过头像的账号（含新注册的）用它，没配过就是 null
    let default_avatar = match state.settings.default_avatar_url().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };
    let mut default_avatars = match state.settings.default_avatar_album().await {
        Ok(Some(id)) => avatar_album_urls(&state, id).await.unwrap_or_default(),
        _ => Vec::new(),
    };
    if default_avatars.is_empty() {
        default_avatars = match state.settings.default_avatar_urls().await {
            Ok(value) => value,
            Err(err) => return error_response(err),
        };
    }
    let terms = match terms_summary(&state, auth.as_ref()).await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };
    // 维护模式期间由公告向全体用户公示：不再看管理员原先配的公告，
    // 统一弹「维护模式（只读）」；公告版本跟着维护文案走。
    let (announcement_title, announcement_body, announcement_version, announcement_active, announcement_starts, announcement_ends) =
        if site.maintenance.enabled {
            let message = if site.maintenance.message.trim().is_empty() {
                "站点正在维护，暂时只能浏览公开图片。"
            } else {
                site.maintenance.message.trim()
            };
            let title = "维护模式".to_string();
            let body = format!("{message}\n\n当前站点处于维护模式（只读），除管理员外不可修改内容。");
            let raw = format!("{title}\n{body}");
            let version: String = pixora_crypto::hash::sha256_hex(raw.as_bytes())
                .chars()
                .take(16)
                .collect();
            (title, body, version, true, None, None)
        } else {
            (
                site.announcement.title.clone(),
                site.announcement.body.clone(),
                site.announcement.version(),
                site.announcement.is_active(chrono::Utc::now()),
                site.announcement.starts_at.clone(),
                site.announcement.ends_at.clone(),
            )
        };
    let announcement_read = match auth.as_ref() {
        Some(authenticated) => state
            .announcement_read(authenticated.user.id, &announcement_version)
            .await
            .unwrap_or(false),
        None => false,
    };
    let music = match state.settings.music().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };

    let response = finish::<serde_json::Value>(Ok(serde_json::json!({
        "name": site.name,
        "base_url": state.base_url().await,
        "upload_prefix": site.upload_prefix,
        "plaza_grid_columns": site.plaza_grid_columns,
        "plaza_auto_refresh_seconds": site.plaza_auto_refresh_seconds,
        // 前端据此决定要不要显示顶部播放按钮；歌单内容走 /music/playlist
        "music": {
            "enabled": music.enabled,
            "source": music.source,
            "autoplay": music.autoplay,
            "default_volume": music.default_volume,
        },
        "recycle_retention_days": state
            .settings
            .retention_days()
            .await
            .unwrap_or(0),
        "registration_open": registration_open,
        "page_art": state.settings.page_art().await.unwrap_or_default(),
        "registration_closed_reason": registration_closed_reason,
        // 注册邮箱白名单：注册页据此提前说明「只收这些域名」，
        // 免得用户填完邮箱、点了发码才知道不行
        "register_email_domains": site.email_domains.domains(),
        "about":state.settings.string("site.about","").await.unwrap_or_default(),
        "feedback_enabled":!state.settings.string("feedback.to","").await.unwrap_or_default().is_empty(),
        "site_mode": site.site_mode,
        "plaza_public": site.plaza_public,
        // 首页公告：只要有正文就下发；enabled 关掉时前端不弹。
        // version 由标题与正文算出，用户确认后前端按它记住，改了内容会重新弹
        "announcement": {
            // 定时窗口未到/已过时这里就是 false，前端不需要自己比较时间
            "enabled": announcement_active,
            "title": announcement_title,
            "body": announcement_body,
            "version": announcement_version,
            "starts_at": announcement_starts,
            "ends_at": announcement_ends,
            // 登录用户的服务端已读状态：换设备/清缓存也不会重复弹
            "read": announcement_read,
        },
        "formats": upload.formats,
        "max_file_bytes": upload.max_file_bytes,
        "max_batch_size": upload.max_batch,
        "max_pixels": upload.max_pixels,
        "max_width": upload.max_width,
        "max_height": upload.max_height,
        // 队列深度：客户端队列据此限长（管理员也一样受它约束）
        "queue_depth": upload.queue_depth,
        "thumb_client": upload.thumb_client,
        "thumb_server_fallback": upload.thumb_server_fallback,
        "appeal_email": mail.appeal_email,
        "background": background,
        // 多图背景与展示参数；旧前端只读 background，新前端优先读 backgrounds
        "backgrounds": site.background_urls,
        // 移动端单独一组；空数组表示手机上没有壁纸
        "backgrounds_mobile": site.background_urls_mobile,
        // 暗色主题专用的一组；空数组表示暗色下没有壁纸
        "backgrounds_dark": site.background_urls_dark,
        "backgrounds_mobile_dark": site.background_urls_mobile_dark,
        "background_opacity": site.background_opacity,
        // 壁纸上卡片的不透明度（百分比），前端写进 --card-alpha
        "card_opacity": site.card_opacity,
        "background_blur": site.background_blur,
        "background_mode": site.background_mode,
        "background_interval": site.background_interval,
        // 随机图从哪来。地址只给「用哪个来源」，第三方 API 的具体地址不出库
        "background_random_source": site.background_random_source,
        "background_random_collection": site.background_random_collection,
        "maintenance": {
            "enabled": site.maintenance.enabled,
            "message": site.maintenance.message,
        },
        // 站点默认头像：账号自己没设头像时前端回落到它，再没有就回落到内置翼标
        "default_avatar": default_avatar,
        // 头像合集：前端每次会话从里面随机取一张，让没设头像的账号也有变化
        "default_avatars": default_avatars,
        // 本站支持哪些登录方式：登录页/注册页照着它渲染按钮，
        // 没启用的（或凭据没配全的）不出现——摆一个点了报错的按钮最糟
        "login_methods": state.login_methods().await.unwrap_or_default(),
        // 会话有效期：界面上要写清楚「多久不动会掉线」，这不是秘密
        "session": {
            "idle_minutes": state.settings.session().await.map(|s| s.idle_minutes).unwrap_or(0),
            "absolute_days": state.settings.session().await.map(|s| s.absolute_days).unwrap_or(0),
        },
        "installed": installed,
        "terms": terms,
        // 未登录也能上传时，前端照着访客账号那套额度限流：队列深度、单批张数、
        // 并发都按它来，不然本地排了一堆、服务端一件件拒
        "guest_upload": null,
    })));

    // 上面那份 body 是 finish() 拼好的，这里只需要再挂一个 Set-Cookie
    match csrf_cookie {
        Some(cookie) => crate::http::with_cookies(response, crate::http::cookie_headers(cookie)),
        None => response,
    }
}

/// 条款摘要：`required` 只对「带着有效会话」的请求有意义。
///
/// 判定口径：**同意记录以版本为单位**。生效版本存在但没有该用户的同意行，
/// 就是「必须先同意」。未登录恒为 `false`——游客还没法同意任何东西，
/// 报 `true` 只会让登录页显示一个点了没用的弹窗。
async fn terms_summary(
    state: &Arc<AppState>,
    auth: Option<&Authenticated>,
) -> pixora_core::Result<serde_json::Value> {
    let active = state.repo.active_terms().await?;
    let Some(active) = active.as_ref() else {
        // 实例还没发布过条款：不该拦人，版本号与条数都给空值
        return Ok(serde_json::json!({
            "required": false,
            "version": serde_json::Value::Null,
            "articles": 0,
        }));
    };

    let required = match auth {
        None => false,
        Some(auth) => state.requires_consent_for(&auth.user, active).await?,
    };

    Ok(serde_json::json!({
        "required": required,
        "version": active.version,
        "articles": active.article_count(),
    }))
}

/// 限制模糊搜索长度与标签子查询数，兼容广场显示的 40 个热门标签。
pub(super) fn validate_discovery_query(q: Option<&str>, tags: &[String]) -> pixora_core::Result<()> {
    if q.is_some_and(|s| s.chars().count() > 120) {
        return Err(AppError::bad_request("搜索内容最多 120 个字符"));
    }
    if tags.len() > 40 || tags.iter().any(|t| t.chars().count() > 32) {
        return Err(AppError::bad_request("最多筛选 40 个标签，每个标签最多 32 个字符"));
    }
    Ok(())
}

/// `GET /api/v1/plaza` — 公开。
///
/// 关闭广场公开浏览后未登录调用返回 `FORBIDDEN`：这不是「内容为空」，
/// 前端要区分这两种状态（一个是「暂无图片」的空状态，一个是「登录后才能看」）。
pub async fn plaza(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: PeerAddr,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    let auth = match crate::http::authenticate_optional(&state, &headers, rectx.ip.as_deref()).await
    {
        Ok(auth) => auth,
        Err(err) => return crate::http::error_response(err),
    };
    if let Some(auth) = auth.as_ref() {
        if let Err(resp) = super::ensure_scope(auth, "read") {
            return resp;
        }
    }
    let allowed = match state.plaza_album_scope(auth.is_some()).await {
        Ok(ids) => ids,
        Err(err) => return crate::http::error_response(err),
    };

    // 标签多选：优先读 `tags=a,b`，也兼容旧的单标签 `tag=`
    let mut tags: Vec<String> = Vec::new();
    if let Some(list) = query.get("tags") {
        for tag in list.split([',', '，']) {
            let tag = tag.trim();
            if !tag.is_empty() && !tags.iter().any(|item| item == tag) {
                tags.push(tag.to_string());
            }
        }
    }
    if tags.is_empty() {
        if let Some(tag) = parse_str(&query, "tag") {
            tags.push(tag.to_string());
        }
    }

    let keyword = parse_str(&query, "q");
    if let Err(err) = validate_discovery_query(keyword, &tags) {
        return crate::http::error_response(err);
    }
    finish_page(
        state
            .list_plaza(
                keyword,
                &tags,
                parse_str(&query, "tag_mode"),
                parse_str(&query, "sort"),
                parse_i64(&query, "seed").unwrap_or(0).max(0) as u64,
                parse_i64(&query, "page"),
                parse_i64(&query, "per_page"),
                &allowed,
            )
            .await,
    )
}

/// `POST /api/v1/announcements/{version}/read` — 登录用户确认公告。
///
/// 只有登录用户才有地方记；游客由前端 sessionStorage/localStorage 兜底。
pub async fn announcement_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    method: Method,
    peer: PeerAddr,
    Path(version): Path<String>,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    let auth = match super::require_user(&state, &headers, rectx.ip.as_deref(), &method).await {
        Ok(auth) => auth,
        Err(resp) => return resp,
    };
    match state.mark_announcement_read(auth.user.id, &version).await {
        Ok(()) => finish::<serde_json::Value>(Ok(serde_json::json!({
            "ok": true,
            "csrf_token": crate::http::cookie_value(&headers, crate::http::CSRF_COOKIE),
        }))),
        Err(err) => crate::http::error_response(err),
    }
}

/// `GET /api/v1/site/avatar` — 公开。站点默认头像本体（上传进库的那张）。
///
/// 与背景图同一条路：地址里带 `?v=<更新时间>`，可以放心长缓存。没上传过时
/// 返回 404，前端回落到内置翼标头像。
pub async fn site_avatar(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    serve_site_asset(
        &state,
        &headers,
        pixora_core::settings::keys::AVATAR_ASSET_KEY,
        "默认头像",
    )
    .await
}

/// `GET /api/v1/site/backgrounds/random` — 公开。站点背景用的随机图。
///
/// 前端只调这一个地址，具体取哪里由后台配置决定。`plaza` 取广场公开图，
/// 筛选口径跟 `/random?scope=plaza` 一样；`collection` 取管理员命名的公开
/// 相册合集；`custom` 取管理员填的第三方 API，由服务端代取，地址不出现在
/// `/site` 里，也不受对方 CORS 限制。
///
/// `device` 和 `theme` 决定用哪一组配置。那一组没设置来源就返回空数组，
/// 前台按「没有壁纸」处理，停在纯色背景上，不去借别组的配置。
pub async fn background_random(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: PeerAddr,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let count = params
        .get("count")
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(16)
        .min(24);

    let appearance = match state.settings.appearance().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err),
    };
    // 四组各配各的：亮/暗 × 桌面/移动
    let mobile = params
        .get("device")
        .map(|value| value.trim().eq_ignore_ascii_case("mobile"))
        .unwrap_or(false);
    let dark = params
        .get("theme")
        .map(|value| value.trim().eq_ignore_ascii_case("dark"))
        .unwrap_or(false);
    let pick = appearance.random_for(mobile, dark);
    let source = pick.source.as_str();
    let collection = pick.collection.as_str();
    let albums = &pick.albums;
    let api = pick.api.as_str();

    // 没设置来源：这一组就没有随机图，给空数组让前台退回纯色
    if source.is_empty() {
        return finish::<serde_json::Value>(Ok(serde_json::json!([])));
    }

    if source == "custom" {
        if api.trim().is_empty() {
            return crate::http::error_response(AppError::bad_request(
                "自定义随机图 API 还没填地址",
            ));
        }
        return match fetch_custom_backgrounds(&state, api, count).await {
            Ok(urls) if !urls.is_empty() => finish::<serde_json::Value>(Ok(serde_json::json!(urls))),
            Ok(_) => crate::http::error_response(AppError::not_found("随机图")),
            Err(err) => crate::http::error_response(err),
        };
    }

    let mut filter = RandomFilter {
        public_only: true,
        ..Default::default()
    };

    // 合集可能压根没建、被删了，或者里面的相册后来全转成了私有。
    // 这几种情况都退回广场随机图，不能因为一个名字失效就让壁纸空着。
    let mut used_collection = false;
    if source == "collection" {
        // 手选的相册优先。两种挑法各存一份，管理员在界面上切换时不用重选
        let mut ids: Vec<i64> = albums.to_vec();
        let name = collection.trim();
        if ids.is_empty() && !name.is_empty() {
            let collections = match state.settings.plaza_collections().await {
                Ok(value) => value,
                Err(err) => return crate::http::error_response(err),
            };
            if let Some(picked) = collections.get(name) {
                ids = picked.clone();
            }
        }
        if !ids.is_empty() {
            let allowed = match state.repo.list_public_albums().await {
                Ok(albums) => albums
                    .into_iter()
                    .map(|album| album.id)
                    .collect::<std::collections::HashSet<_>>(),
                Err(err) => return crate::http::error_response(err.into()),
            };
            let ids: Vec<i64> = ids.into_iter().filter(|id| allowed.contains(id)).collect();
            if !ids.is_empty() {
                filter.album_ids = ids;
                used_collection = true;
            }
        }
        if !used_collection {
            tracing::warn!(
                collection = %collection,
                albums = albums.len(),
                mobile,
                dark,
                "背景随机图的合集或相册不可用，退回广场随机图"
            );
        }
    }

    if !used_collection {
        // 与广场同一个口径：管理员挑过展示范围时只从那些相册里取
        let site = match state.settings.site(state.config.base_url.as_deref()).await {
            Ok(site) => site,
            Err(err) => return crate::http::error_response(err),
        };
        if !site.plaza_public {
            let ctx = request_context(&state, &headers, peer.addr()).await;
            match crate::http::authenticate_optional(&state, &headers, ctx.ip.as_deref()).await {
                Ok(Some(auth)) if auth.require_scope("read").is_ok() => {}
                Ok(_) => return finish::<serde_json::Value>(Ok(serde_json::json!([]))),
                Err(err) => return crate::http::error_response(err),
            }
        }
        // 相册后来变为私有时，在取图 SQL 内过滤，不能把空交集解释为无限制。
        filter.album_ids = site.plaza_album_ids;
    }

    let picked = match state.repo.random_images(&filter, count).await {
        Ok(items) => items,
        Err(err) => return crate::http::error_response(err.into()),
    };
    if picked.is_empty() {
        return crate::http::error_response(AppError::not_found("随机图"));
    }
    let root = state.direct_root().await;
    let urls: Vec<String> = picked.iter()
        .map(|view| AppState::image_url(&root, &view.sha256, &view.ext, false))
        .collect();
    finish::<serde_json::Value>(Ok(serde_json::json!(urls)))
}

/// 代取管理员填的随机图 API，从返回内容里挑出图片地址。
///
/// 直接返回图片（302 跟到图片上）、字符串数组、对象数组（`url` / `imgurl` /
/// `image` / `src`）都认。认不出来就当空结果，前端用已上传的背景图兜底。
async fn fetch_custom_backgrounds(
    state: &Arc<AppState>,
    api: &str,
    count: i64,
) -> Result<Vec<String>, AppError> {
    let api = api.trim();
    if !(api.starts_with("https://") || api.starts_with("http://")) {
        return Err(AppError::bad_request("自定义随机图 API 必须以 http(s):// 开头"));
    }
    let response = state
        .http
        .get(api)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|err| AppError::bad_request(format!("随机图 API 请求失败：{err}")))?;

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    // 直接返回图片的接口（302 跟随后落在图片上）：最终地址就是背景图
    if content_type.starts_with("image/") {
        return Ok(vec![response.url().to_string()]);
    }

    let text = response
        .text()
        .await
        .map_err(|err| AppError::bad_request(format!("随机图 API 返回内容读取失败：{err}")))?;
    // 兜底上限：第三方接口返回一整本相册时，没必要全读进内存
    if text.len() > 2 * 1024 * 1024 {
        return Err(AppError::bad_request("随机图 API 返回内容过大"));
    }
    let value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|err| AppError::bad_request(format!("随机图 API 没有返回 JSON：{err}")))?;

    let mut urls: Vec<String> = Vec::new();
    collect_image_urls(&value, &mut urls, count as usize);
    Ok(urls)
}

/// 从任意 JSON 结构里挑出像图片地址的字符串，最多 `limit` 个。
fn collect_image_urls(value: &serde_json::Value, out: &mut Vec<String>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    match value {
        serde_json::Value::String(text) => {
            let text = text.trim();
            if (text.starts_with("https://") || text.starts_with("http://") || text.starts_with('/'))
                && !out.iter().any(|item| item == text)
            {
                out.push(text.to_string());
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_image_urls(item, out, limit);
                if out.len() >= limit {
                    break;
                }
            }
        }
        serde_json::Value::Object(map) => {
            // 先认约定的几个键，没有再退到「任意字符串字段」
            for key in ["url", "imgurl", "image", "src", "img", "data", "images", "list"] {
                if let Some(item) = map.get(key) {
                    collect_image_urls(item, out, limit);
                }
            }
            if out.is_empty() {
                for item in map.values() {
                    collect_image_urls(item, out, limit);
                }
            }
        }
        _ => {}
    }
}

/// 站点资产（背景图 / 默认头像）共用的发法：ETag + 一天缓存 + nosniff。
async fn serve_site_asset(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    asset_key: &str,
    label: &str,
) -> Response {
    let asset = match state.repo.get_asset(asset_key).await {
        Ok(Some(asset)) => asset,
        Ok(None) => return crate::http::error_response(AppError::not_found(label)),
        Err(err) => return crate::http::error_response(err.into()),
    };
    let (bytes, version) = asset;
    let _ = version;

    let etag = format!("\"{}\"", pixora_crypto::hash::sha256_hex(&bytes));
    if headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim() == etag)
        .unwrap_or(false)
    {
        let mut response = axum::http::StatusCode::NOT_MODIFIED.into_response();
        if let Ok(value) = axum::http::HeaderValue::from_str(&etag) {
            response
                .headers_mut()
                .insert(axum::http::header::ETAG, value);
        }
        return response;
    }

    let mime = pixora_core::media::sniff(&bytes)
        .map(|item| item.mime)
        .unwrap_or("application/octet-stream");
    let mut response = (axum::http::StatusCode::OK, bytes).into_response();
    if let Ok(value) = axum::http::HeaderValue::from_str(mime) {
        response
            .headers_mut()
            .insert(axum::http::header::CONTENT_TYPE, value);
    }
    if let Ok(value) = axum::http::HeaderValue::from_str(&etag) {
        response
            .headers_mut()
            .insert(axum::http::header::ETAG, value);
    }
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("public, max-age=86400"),
    );
    response.headers_mut().insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    if mime == "image/svg+xml" {
        // 站点资产上传时已经净化过，这里再补一层沙箱：万一净化有漏网，
        // 直接打开 `/site/background` 或 `/site/avatar` 也不会执行脚本。
        response.headers_mut().insert(
            "Content-Security-Policy",
            axum::http::HeaderValue::from_static(
                "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; \
                 img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
            ),
        );
    }
    response
}

/// `GET /api/v1/site/background` — 公开。站点背景图本体（上传进库的那张）。
///
/// 地址里带 `?v=<更新时间>`，所以可以放心长缓存：换图之后 URL 就变了。
/// 没有上传过背景图时返回 404，前端会退回无背景图的样子。
pub async fn site_background(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    serve_site_asset(
        &state,
        &headers,
        pixora_core::settings::keys::BACKGROUND_ASSET_KEY,
        "背景图",
    )
    .await
}

/// `GET /api/v1/site/background/{asset}` — 公开。多图背景里的某一张。
///
/// `asset` 只允许字母数字、`-`、`_`：这是数据键名的一部分，不能让它拼出
/// 别的 `storage_objects` 键。
pub async fn site_background_asset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(asset): Path<String>,
) -> Response {
    if asset.is_empty()
        || asset.len() > 80
        || !asset
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return crate::http::error_response(AppError::NotFound("背景图不存在".into()));
    }
    let key = format!(
        "{}{asset}",
        pixora_core::settings::keys::BACKGROUND_ASSET_PREFIX
    );
    serve_site_asset(&state, &headers, &key, "背景图").await
}

/// `GET /api/v1/terms` — 公开（带会话时多回「我同意了没」）。
pub async fn terms(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: PeerAddr,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    let auth = match crate::http::authenticate_optional(&state, &headers, rectx.ip.as_deref()).await
    {
        Ok(auth) => auth,
        Err(err) => return crate::http::error_response(err),
    };

    let active = match state.repo.active_terms().await {
        Ok(value) => value,
        Err(err) => return crate::http::error_response(err.into()),
    };

    // 同意记录按版本取；未登录就只有 current 与历史
    let consents = match auth.as_ref() {
        Some(auth) => match state.repo.list_consents(auth.user.id).await {
            Ok(value) => value,
            Err(err) => return crate::http::error_response(err.into()),
        },
        None => Vec::new(),
    };
    let agreed_ids: std::collections::HashSet<i64> =
        consents.iter().map(|item| item.version_id).collect();

    let consent = consents
        .iter()
        .find(|item| active.as_ref().map(|active| active.id) == Some(item.version_id))
        .map(|item| {
            serde_json::json!({
                "agreed_at": rfc3339(item.agreed_at),
                "ip": item.ip,
                "version": item.version,
            })
        });

    let history = match state.repo.list_terms().await {
        Ok(rows) => rows,
        Err(err) => return crate::http::error_response(err.into()),
    };
    let history: Vec<serde_json::Value> = history
        .into_iter()
        // 草稿不该出现在前台的「历史版本」里：它还没对外过一次
        .filter(|row| row.version.status != pixora_repo::model::terms_status::DRAFT)
        .map(|row| {
            serde_json::json!({
                "id": row.version.id,
                "version": row.version.version,
                "summary": row.version.summary,
                "effective_at": row.version.effective_at.map(rfc3339),
                "status": row.version.status,
                "agreed": agreed_ids.contains(&row.version.id),
            })
        })
        .collect();

    // 没有生效版本就等于「没有可同意的对象」；有生效版本才看同意记录
    let required = match (auth.as_ref(), active.as_ref()) {
        (None, _) | (_, None) => false,
        (Some(_), Some(active)) => agreed_ids.is_empty() || (active.require_reconsent && !agreed_ids.contains(&active.id)),
    };

    finish::<serde_json::Value>(Ok(serde_json::json!({
        "current": active.as_ref().map(terms_body),
        "consent": consent,
        "required": required,
        "history": history,
    })))
}

/// 条款正文的对外形状。
fn terms_body(version: &TermsVersion) -> serde_json::Value {
    serde_json::json!({
        "id": version.id,
        "version": version.version,
        "title": version.title,
        "body": version.body,
        "summary": version.summary,
        "articles": version.article_count(),
        "effective_at": version.effective_at.map(rfc3339),
        "published_at": version.published_at.map(rfc3339),
    })
}

/// `POST /api/v1/terms/consent` — 需要登录。
///
/// 只增不改：同意记录里冗余存一份版本号，条款日后被删也查得到「当初同意的是哪一版」。
/// 提交一个还没有发布的版本号是无效操作（用户不可能看到草稿），直接拒绝。
pub async fn terms_consent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    method: axum::http::Method,
    peer: PeerAddr,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    let auth = match super::require_user(&state, &headers, rectx.ip.as_deref(), &method).await {
        Ok(auth) => auth,
        Err(resp) => return resp,
    };
    if let Err(resp) = super::ensure_scope(&auth, "write") {
        return resp;
    }

    let version_id = match field_i64(&body, "version_id") {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    if let Err(err) = state.record_terms_consent(
        &auth.user, version_id, rectx.ip.as_deref(), rectx.user_agent.as_deref(),
    ).await {
        return crate::http::error_response(err);
    }
    finish::<serde_json::Value>(Ok(serde_json::json!({
        "agreed_at": rfc3339(pixora_repo::model::now()),
        "csrf_token": crate::http::cookie_value(&headers, crate::http::CSRF_COOKIE),
    })))
}

/// `GET /healthz` — 探活。
///
/// 刻意不套信封：探针（Caddy、K8s、uptime 机器人）只想知道进程活着、库连得上，
/// 给它一层 `{data, error}` 反而要每个探针各写一遍解包逻辑。
/// 库不通时也回 200 但把 `db` 写成错误——探针按字段判断，比按状态码更清楚。
///
/// 注意：`app.rs` 目前把 `/healthz` 接到了 `direct::healthz`（它把这份载荷
/// 包进了信封，与契约第 11 章的「裸对象」形状不一致）。这里保留契约形状的
/// 实现，两处需要合成一处时以本函数的返回体为准。
#[allow(dead_code)]
pub async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let db_ok = state.repo.db().ping().await.is_ok();
    let uptime = (chrono::Utc::now() - state.started_at).num_seconds().max(0);
    let payload = serde_json::json!({
        "status": if db_ok { "ok" } else { "degraded" },
        "db": if db_ok { "ok" } else { "error" },
        "uptime_seconds": uptime,
    });
    (axum::http::StatusCode::OK, axum::Json(payload)).into_response()
}

/// `GET /api/v1/random` — 随机取一张公开图片。
///
/// 默认 302 跳到直链，这样 `<img src="/api/v1/random">` 直接能用：浏览器自己去
/// 取图，服务端不参与传字节。加 `?format=json` 则回一个 JSON（含直链），
/// 方便脚本里先拿地址再决定怎么用。
///
/// 支持的筛选与广场一致：`tag`（精确标签）、`q`（关键词）、`uid`（作者）。
/// 没有符合条件的图片时回 404，而不是随机糊一张不相关的图给用户。
pub async fn random_image(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: PeerAddr,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let rectx = request_context(&state, &headers, peer.addr()).await;
    let auth = match crate::http::authenticate_optional(&state, &headers, rectx.ip.as_deref()).await
    {
        Ok(auth) => auth,
        Err(err) => return error_response(err),
    };
    if let Some(auth) = auth.as_ref() {
        if let Err(resp) = super::ensure_scope(auth, "read") {
            return resp;
        }
    }
    let viewer = auth.as_ref().map(|auth| &auth.user);
    let allowed = match state.plaza_album_scope(viewer.is_some()).await {
        Ok(ids) => ids,
        Err(err) => return error_response(err),
    };

    let param = |key: &str| {
        params
            .get(key)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
    };
    let scope = param("scope").unwrap_or("public").to_ascii_lowercase();
    if !matches!(scope.as_str(), "public" | "plaza" | "mine" | "user") {
        return error_response(AppError::bad_request(
            "scope 只接受 public / plaza / mine / user",
        ));
    }

    let mut filter = RandomFilter::default();
    let mut public_only = true;

    // 先用 uid 定下「看谁的图」；scope=mine / user 会进一步覆盖它。
    if let Some(uid) = param("uid") {
        let target = match state.repo.find_user_by_uid(uid).await {
            Ok(Some(user)) => user,
            Ok(None) => return error_response(AppError::not_found("用户")),
            Err(err) => return error_response(err.into()),
        };
        filter.owner_id = Some(target.id);
    }

    match scope.as_str() {
        "plaza" => {
            filter.album_ids = allowed;
        }
        "mine" => {
            let Some(user) = viewer else {
                return error_response(AppError::Unauthorized);
            };
            filter.owner_id = Some(user.id);
            public_only = false;
        }
        "user" => {
            let Some(user) = viewer else {
                return error_response(AppError::Unauthorized);
            };
            let Some(uid) = param("uid") else {
                return error_response(AppError::bad_request("scope=user 需要 uid"));
            };
            let target = match state.repo.find_user_by_uid(uid).await {
                Ok(Some(target)) => target,
                Ok(None) => return error_response(AppError::not_found("用户")),
                Err(err) => return error_response(err.into()),
            };
            if target.id != user.id && !user.is_admin() {
                return error_response(AppError::forbidden("只能查看自己的随机图"));
            }
            filter.owner_id = Some(target.id);
            public_only = false;
        }
        _ => {}
    }

    if let Some(value) = param("visibility") {
        match value.to_ascii_lowercase().as_str() {
            "public" => filter.visibility = Some("public".into()),
            "private" => {
                let Some(owner) = filter.owner_id else {
                    return error_response(AppError::forbidden(
                        "私有图需要带 Token，并用 scope=mine 或指定相册",
                    ));
                };
                if !viewer.map(|user| user.id == owner || user.is_admin()).unwrap_or(false) {
                    return error_response(AppError::forbidden("不能读取别人的私有图"));
                }
                filter.visibility = Some("private".into());
                public_only = false;
            }
            "any" => {
                let authorized = filter.owner_id.map(|owner| {
                    viewer.map(|user| user.id == owner || user.is_admin()).unwrap_or(false)
                }).unwrap_or(false);
                if !authorized {
                    return error_response(AppError::forbidden(
                        "读取私有图需要 Token，并用 scope=mine 或指定自己的相册",
                    ));
                }
                public_only = false;
            }
            _ => return error_response(AppError::bad_request("visibility 只接受 public / private / any")),
        }
    }

    // 指定相册：album_id 直接查；album 是当前 owner 名下的 slug。
    let album_id = parse_i64(&params, "album_id").filter(|id| *id > 0);
    let album_slug = param("album");
    if album_id.is_some() || album_slug.is_some() {
        let album = if let Some(id) = album_id {
            match state.repo.find_album_by_id(id).await {
                Ok(Some(album)) => album,
                Ok(None) => return error_response(AppError::not_found("相册")),
                Err(err) => return error_response(err.into()),
            }
        } else {
            let Some(owner_id) = filter
                .owner_id
                .or_else(|| viewer.map(|user| user.id))
            else {
                return error_response(AppError::bad_request(
                    "用 album slug 指定相册时，需要同时给 uid，或先登录",
                ));
            };
            match state
                .repo
                .find_album_by_slug(owner_id, album_slug.unwrap_or_default())
                .await
            {
                Ok(Some(album)) => album,
                Ok(None) => return error_response(AppError::not_found("相册")),
                Err(err) => return error_response(err.into()),
            }
        };
        if let Some(owner_id) = filter.owner_id {
            if owner_id != album.owner_id {
                return error_response(AppError::forbidden("相册不属于指定的用户"));
            }
        }
        let can_private = viewer
            .map(|user| user.id == album.owner_id || user.is_admin())
            .unwrap_or(false);
        if album.visibility != "public" && !can_private {
            return error_response(AppError::not_found("相册"));
        }
        if !filter.album_ids.is_empty() && !filter.album_ids.contains(&album.id) {
            return error_response(AppError::not_found("图片"));
        }
        public_only = !can_private;
        filter.album_ids = vec![album.id];
        filter.owner_id = Some(album.owner_id);
    }

    // 管理员命名的集合：先当公开展示集合处理；与相册过滤同时给时取交集。
    if let Some(name) = param("collection") {
        let collections = match state.settings.plaza_collections().await {
            Ok(value) => value,
            Err(err) => return error_response(err),
        };
        let Some(ids) = collections.get(name) else {
            return error_response(AppError::not_found("集合"));
        };
        let allowed = match state.repo.list_public_albums().await {
            Ok(albums) => albums.into_iter().map(|album| album.id).collect::<std::collections::HashSet<_>>(),
            Err(err) => return error_response(err.into()),
        };
        let ids: Vec<i64> = ids.iter().copied().filter(|id| allowed.contains(id)).collect();
        if ids.is_empty() {
            return error_response(AppError::not_found("图片"));
        }
        if filter.album_ids.is_empty() {
            filter.album_ids = ids.clone();
        } else {
            filter.album_ids.retain(|id| ids.contains(id));
        }
        if filter.album_ids.is_empty() {
            return error_response(AppError::not_found("图片"));
        }
        public_only = true;
        filter.visibility = None;
    }

    filter.query = param("q").map(str::to_string);

    // 标签：tag 是旧的单标签参数，tags 支持逗号分隔与 all / any。
    let mut tags: Vec<String> = Vec::new();
    if let Some(tag) = param("tag") {
        tags.push(tag.to_string());
    }
    if let Some(list) = param("tags") {
        for tag in list.split([',', '，']) {
            let tag = tag.trim();
            if !tag.is_empty() {
                tags.push(tag.to_string());
            }
        }
    }
    tags.sort();
    tags.dedup();
    if let Err(err) = validate_discovery_query(filter.query.as_deref(), &tags) {
        return error_response(err);
    }
    let tag_mode = param("tag_mode").unwrap_or("all").to_ascii_lowercase();
    if tag_mode == "any" {
        filter.tags_any = tags;
    } else if tag_mode == "all" {
        filter.tags_all = tags;
    } else {
        return error_response(AppError::bad_request("tag_mode 只接受 all / any"));
    }
    filter.exclude_tag = param("exclude_tag").map(str::to_string);

    if let Some(raw) = param("exclude_ids") {
        filter.exclude_ids = raw
            .split(',')
            .filter_map(|id| id.trim().parse::<i64>().ok())
            .filter(|id| *id > 0)
            .take(100)
            .collect();
    }

    filter.min_width = parse_i64(&params, "min_width").filter(|value| *value > 0);
    filter.min_height = parse_i64(&params, "min_height").filter(|value| *value > 0);
    if let Some(orientation) = param("orientation") {
        let orientation = orientation.to_ascii_lowercase();
        if !matches!(orientation.as_str(), "landscape" | "portrait" | "square") {
            return error_response(AppError::bad_request(
                "orientation 只接受 landscape / portrait / square",
            ));
        }
        filter.orientation = Some(orientation);
    }
    if let Some(raw) = param("ratio") {
        let ratio = if let Some((w, h)) = raw.split_once(':') {
            w.trim().parse::<f64>().ok().zip(h.trim().parse::<f64>().ok())
        } else {
            raw.parse::<f64>().ok().map(|value| (value, 1.0))
        };
        let Some((w, h)) = ratio.filter(|(w, h)| *w > 0.0 && *h > 0.0) else {
            return error_response(AppError::bad_request("ratio 的格式应是 16:9 或 1.78"));
        };
        filter.aspect_ratio = Some(w / h);
    }
    if let Some(raw) = param("since") {
        filter.uploaded_after = match chrono::DateTime::parse_from_rfc3339(raw) {
            Ok(value) => Some(value.with_timezone(&chrono::Utc)),
            Err(_) => return error_response(AppError::bad_request("since 要是 RFC3339 时间")),
        };
    }
    if let Some(raw) = param("until") {
        filter.uploaded_before = match chrono::DateTime::parse_from_rfc3339(raw) {
            Ok(value) => Some(value.with_timezone(&chrono::Utc)),
            Err(_) => return error_response(AppError::bad_request("until 要是 RFC3339 时间")),
        };
    }
    if let Some(raw) = param("window") {
        let hours = raw
            .trim()
            .trim_end_matches(['h', 'H'])
            .parse::<i64>()
            .ok()
            .filter(|value| *value > 0)
            .map(|value| value.min(24 * 365));
        let Some(hours) = hours else {
            return error_response(AppError::bad_request("window 要是小时数，例如 24h"));
        };
        let after = chrono::Utc::now() - chrono::Duration::hours(hours);
        filter.uploaded_after = Some(match filter.uploaded_after {
            Some(existing) if existing > after => existing,
            _ => after,
        });
    }
    filter.weight_recent = match param("weight") {
        None => false,
        Some("recent") => true,
        Some(_) => {
            return error_response(AppError::bad_request("weight 目前只支持 recent"))
        }
    };
    filter.seed = parse_i64(&params, "seed")
        .unwrap_or(0)
        .max(0) as u64;
    filter.public_only = public_only || scope == "plaza";

    let count = match parse_i64(&params, "count") {
        None => 1,
        Some(value) if value >= 1 => value.min(50),
        Some(_) => return error_response(AppError::bad_request("count 至少是 1，最多 50")),
    };
    let picked = match state.repo.random_images(&filter, count).await {
        Ok(items) => items,
        Err(err) => return error_response(err.into()),
    };
    if picked.is_empty() {
        return error_response(AppError::not_found("图片"));
    }

    let mut payloads: Vec<serde_json::Value> = Vec::with_capacity(picked.len());
    let root = state.direct_root().await;
    for view in &picked {
        let url = AppState::image_url(&root, &view.sha256, &view.ext, false);
        let thumb = AppState::image_url(&root, &view.sha256, &view.ext, true);
        let mut payload = serde_json::json!({
            "url": url,
            "thumb_url": thumb,
            "id": view.id,
            "width": view.width,
            "height": view.height,
            "size": view.size,
            "ext": view.ext,
            "tags": view.tags,
        });
        if viewer.is_some_and(|user| user.id == view.owner_id || user.is_admin()) {
            payload["owner_uid"] = serde_json::json!(view.owner_uid);
        }
        payloads.push(payload);
    }

    if payloads.len() > 1 || param("format").map(|value| value == "json").unwrap_or(false) {
        let body = if payloads.len() == 1 {
            payloads.pop().unwrap_or(serde_json::Value::Null)
        } else {
            serde_json::Value::Array(payloads)
        };
        return finish(Ok(body));
    }

    // 302 而不是 301：随机结果不该被永久缓存下来。
    let first = payloads.pop().unwrap_or(serde_json::Value::Null);
    let url = first
        .get("url")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let mut response = (StatusCode::FOUND, [(header::LOCATION, url)]).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}
