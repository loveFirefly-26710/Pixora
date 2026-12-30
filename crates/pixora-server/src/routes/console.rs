use super::{sharing::owner, PeerAddr};
use crate::http::{error_response, finish};
use axum::{
    extract::State,
    http::{HeaderMap, Method},
    response::Response,
    Json,
};
use pixora_core::{AppError, AppState, Result};
use pixora_repo::{get_str, Args};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
type Db = Arc<AppState>;

pub fn nickname(raw: &str) -> Result<String> {
    let n = raw.trim();
    if !(2..=16).contains(&n.chars().count())
        || !n
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '·'))
    {
        return Err(AppError::bad_request(
            "昵称使用 2–16 个中文、字母、数字、下划线、短横线或间隔号",
        ));
    }
    Ok(n.to_string())
}
pub async fn set_name(s: &AppState, id: i64, n: &str) -> Result<()> {
    s.repo
        .db()
        .execute(
            "UPDATE users SET nickname=? WHERE id=?",
            Args::new().text(nickname(n)?).int(id),
        )
        .await?;
    Ok(())
}
pub async fn name(s: &AppState, id: i64) -> Result<String> {
    Ok(get_str(
        &s.repo
            .db()
            .fetch_one("SELECT nickname FROM users WHERE id=?", Args::new().int(id))
            .await?,
        "nickname",
    )?)
}
pub async fn admin(
    s: &Db,
    h: &HeaderMap,
    m: &Method,
    p: PeerAddr,
) -> std::result::Result<i64, Response> {
    let id = owner(s, h, m, p).await?;
    match s.repo.find_user_by_id(id).await {
        Ok(Some(u)) if u.is_admin() => Ok(id),
        _ => Err(error_response(AppError::forbidden("仅管理员可配置"))),
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    pub about: String,
    pub recipient: String,
}
pub async fn config(State(s): State<Db>, h: HeaderMap, m: Method, p: PeerAddr) -> Response {
    if let Err(e) = admin(&s, &h, &m, p).await {
        return e;
    }
    finish::<Value>(async{
        Ok(json!({"about":s.settings.string("site.about","").await?,"recipient":s.settings.string("feedback.to","").await?}))
    }.await)
}
pub async fn configure(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Preferences>,
) -> Response {
    let id = match admin(&s, &h, &m, p).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    finish::<Value>(
        async {
            if b.about.chars().count() > 1500
            {
                return Err(AppError::bad_request("简介最多 1500 字"));
            }
            let to = if b.recipient.trim().is_empty() {
                String::new()
            } else {
                pixora_core::auth::normalize_email_input(&b.recipient)?
            };
            s.settings.set("site.about", b.about.trim()).await?;
            s.settings.set("feedback.to", &to).await?;
            s.audit_detail("site.preferences", Some(id), "site", json!({}), None)
                .await;
            Ok(json!({"ok":true}))
        }
        .await,
    )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Feedback {
    kind: String,
    message: String,
}
pub async fn feedback(
    State(s): State<Db>,
    h: HeaderMap,
    m: Method,
    p: PeerAddr,
    Json(b): Json<Feedback>,
) -> Response {
    let id = match owner(&s, &h, &m, p).await {
        Ok(id) => id,
        Err(e) => return e,
    };
    finish::<Value>(async{
        if !matches!(b.kind.as_str(),"功能建议"|"问题反馈"|"其他")||!(5..=3000).contains(&b.message.trim().chars().count()){return Err(AppError::bad_request("请填写 5–3000 字反馈"))}
        let to=s.settings.string("feedback.to","").await?;
        if to.is_empty(){return Err(AppError::bad_request("站点尚未配置收件邮箱"))}
        let u=s.repo.find_user_by_id(id).await?.ok_or(AppError::Unauthorized)?;
        let now=chrono::Utc::now().timestamp();
        if s.repo.db().execute("UPDATE users SET feedback_after=? WHERE id=? AND feedback_after<=?",Args::new().int(now+120).int(id).int(now)).await?!=1{return Err(AppError::bad_request("每两分钟可提交一次，请稍后再试"))}
        let n=name(&s,id).await?;
        let delivery=s.dispatch_mail(&to,"feedback",json!({"kind":b.kind,"sender":format!("{}（{}）",n,u.email),"message":b.message.trim()})).await?;
        Ok(json!({"delivered":delivery.delivered}))
    }.await)
}

#[cfg(test)]
mod tests {
    #[test]
    fn nickname_rules() {
        assert!(super::nickname(&"萤".repeat(16)).is_ok());
        assert!(super::nickname(&"萤".repeat(17)).is_err());
        for v in [
            "",
            "a",
            "<svg onload=1>",
            "' OR 1=1",
            "ab\u{202e}cd",
            "1234567890123456789012345",
        ] {
            assert!(super::nickname(v).is_err())
        }
        assert!(super::nickname("流萤_01").is_ok());
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Close{email:String,password:String,code:String}
pub async fn close_account(State(s):State<Db>,h:HeaderMap,m:Method,p:PeerAddr,Json(b):Json<Close>)->Response{
    let id=match owner(&s,&h,&m,p).await{Ok(id)=>id,Err(e)=>return e};
    let result:Result<Value>=async{
        let u=s.repo.find_user_by_id(id).await?.ok_or(AppError::Unauthorized)?;
        if u.is_admin()||pixora_core::guest::is_guest(&u)||crate::http::impersonator_cookie(&h).is_some()
            ||s.install_admin_uid().await?.as_deref()==Some(&u.uid){
            return Err(AppError::forbidden("管理员、系统账号及代登录会话无法自助注销"))
        }
        if !b.email.trim().eq_ignore_ascii_case(&u.email)||b.password.is_empty()||b.password.len()>1024{
            return Err(AppError::bad_request("请填写本人注册邮箱和当前密码"))
        }
        let now=chrono::Utc::now().timestamp();
        if s.repo.db().execute("UPDATE users SET closure_after=? WHERE id=? AND closure_after<=?",Args::new().int(now+30).int(id).int(now)).await?!=1{return Err(AppError::bad_request("请间隔 30 秒后重试"))}
        if !s.verify_password(&b.password,&u.password_hash).await?{
            return Err(AppError::bad_request("当前密码不正确"))
        }
        if u.totp_enabled&&!pixora_crypto::totp::verify(u.totp_secret.as_deref().ok_or(AppError::TotpRequired)?,b.code.trim(),1)?{
            return Err(AppError::TotpInvalid("验证码错误或过期".into()))
        }
        let files=s.repo.delete_verified_user(&u).await?;
        s.reclaim_purged(files).await;
        s.audit_detail("account_delete",None,&u.uid,json!({"via":"self"}),None).await;
        Ok(json!({"ok":true}))
    }.await;
    let success=result.is_ok();
    let mut response=finish(result);
    if success{response.headers_mut().extend(crate::http::clear_cookies(&s))}
    response
}
