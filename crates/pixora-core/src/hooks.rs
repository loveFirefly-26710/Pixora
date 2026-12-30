//! Administrator-enabled outbound events. Destinations and credentials are deployment-only.
use crate::{AppError, AppState, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use pixora_repo::{get_i64, get_str, Args, Repo};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::{collections::BTreeMap, time::Duration};

const TOPICS: [&str; 5] = [
    "image.created",
    "image.removed",
    "image.restored",
    "album.created",
    "team.images_added",
];
const DELAYS: [i64; 4] = [30, 120, 600, 3600];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    url: String,
    secret: String,
    #[serde(default)]
    events: Option<Vec<String>>,
}
impl Target {
    fn allows(&self, topic: &str) -> bool {
        TOPICS.contains(&topic)
            && self
                .events
                .as_ref()
                .is_none_or(|list| list.iter().any(|v| v == topic))
    }
    fn binding(&self) -> String {
        pixora_crypto::token::token_hash(&self.url)
    }
}
pub struct Hooks {
    targets: BTreeMap<String, Target>,
    client: Client,
}
fn invalid() -> AppError {
    AppError::bad_request("PIXORA_WEBHOOK_TARGETS 配置无效，请检查名称、HTTPS 地址和签名密钥")
}
impl Hooks {
    pub fn from_env() -> Result<Self> {
        let raw = match std::env::var("PIXORA_WEBHOOK_TARGETS") {
            Ok(s) => s,
            Err(std::env::VarError::NotPresent) => "{}".into(),
            Err(_) => return Err(invalid()),
        };
        Self::parse(&raw)
    }
    fn parse(raw: &str) -> Result<Self> {
        let targets: BTreeMap<String, Target> = serde_json::from_str(raw).map_err(|_| invalid())?;
        if targets.len() > 16 {
            return Err(invalid());
        }
        for (alias, target) in &targets {
            let url = Url::parse(&target.url).map_err(|_| invalid())?;
            if !(1..=40).contains(&alias.len())
                || !alias
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
                || url.scheme() != "https"
                || url.host().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || target.events.as_ref().is_some_and(|events| {
                    events.iter().any(|event| !TOPICS.contains(&event.as_str()))
                })
                || target.secret.trim().len() < 32
            {
                return Err(invalid());
            }
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| AppError::internal("Webhook 客户端初始化失败"))?;
        Ok(Self { targets, client })
    }

    async fn set(&self, repo: &Repo, dest: &str, topic: &str, enabled: bool) -> Result<()> {
        if !TOPICS.contains(&topic) {
            return Err(AppError::bad_request("不支持的订阅事件"));
        }
        let binding = match self.targets.get(dest) {
            Some(t) if enabled && !t.allows(topic) => {
                return Err(AppError::forbidden("接收端未获此事件权限"))
            }
            Some(t) => t.binding(),
            None if !enabled => String::new(),
            _ => return Err(AppError::bad_request("请先配置接收端")),
        };
        if enabled && repo.db().exists("SELECT 1 FROM hook_subscriptions WHERE destination=? AND topic=? AND binding=?", Args::new().text(dest).text(topic).text(&binding)).await? {return Ok(())}
        let generation = if enabled {
            let random = pixora_crypto::token::new_reset_token()
                .map_err(|_| AppError::internal("创建订阅失败"))?;
            Some(pixora_crypto::token::token_hash(&random))
        } else {
            None
        };
        repo.configure_hook(dest, topic, &binding, generation.as_deref())
            .await?;
        Ok(())
    }

    async fn send(&self, target: &Target, body: &str, stamp: i64) -> (bool, String) {
        let mut mac = Hmac::<Sha256>::new_from_slice(target.secret.as_bytes()).expect("HMAC key");
        mac.update(format!("{stamp}.").as_bytes());
        mac.update(body.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());
        let response = self
            .client
            .post(&target.url)
            .header("Content-Type", "application/json")
            .header("X-Pixora-Timestamp", stamp.to_string())
            .header("X-Pixora-Signature", format!("sha256={signature}"))
            .body(body.to_owned())
            .send()
            .await;
        match response {
            Ok(r) => (
                r.status().is_success(),
                format!("HTTP {}", r.status().as_u16()),
            ),
            Err(e) if e.is_timeout() => (false, "timeout".into()),
            Err(_) => (false, "network".into()),
        }
    }

    pub async fn deliver_one(&self, repo: &Repo) -> Result<bool> {
        let db = repo.db();
        let now = Utc::now().timestamp();
        let Some(row)=db.fetch_optional("SELECT d.*,s.binding FROM hook_deliveries d JOIN hook_subscriptions s ON s.generation=d.generation AND s.destination=d.destination AND s.topic=d.topic WHERE d.phase IN ('pending','sending') AND d.due_at<=? ORDER BY d.due_at,d.id LIMIT 1",Args::new().int(now)).await? else{return Ok(false)};
        let id = get_i64(&row, "id")?;
        let dest = get_str(&row, "destination")?;
        let topic = get_str(&row, "topic")?;
        let binding = get_str(&row, "binding")?;
        let attempts = get_i64(&row, "attempts")?;
        let target = self
            .targets
            .get(&dest)
            .filter(|t| t.binding() == binding && t.allows(&topic));
        if target.is_none() || attempts >= 5 {
            db.execute("UPDATE hook_deliveries SET phase='failed',outcome=? WHERE id=? AND phase IN ('pending','sending') AND due_at<=?",
                Args::new().text(if target.is_none(){"unconfigured"}else{"interrupted"}).int(id).int(now)).await?;
            return Ok(true);
        }
        // Lease one job. An expired lease is reclaimable after a restart.
        if db.execute("UPDATE hook_deliveries SET phase='sending',due_at=?,attempts=attempts+1 WHERE id=? AND attempts=? AND due_at<=? AND phase IN ('pending','sending')",
            Args::new().int(now+60).int(id).int(attempts).int(now)).await?!=1{return Ok(true)}
        let body=json!({"version":1,"id":id.to_string(),"event":topic,"resource_id":get_str(&row,"resource_id")?,"created_at":get_i64(&row,"created_at")?}).to_string();
        let (ok, outcome) = self.send(target.expect("checked above"), &body, now).await;
        let delay = DELAYS.get(attempts as usize);
        let phase = if ok {
            "delivered"
        } else if delay.is_some() {
            "pending"
        } else {
            "failed"
        };
        db.execute("UPDATE hook_deliveries SET phase=?,outcome=?,due_at=? WHERE id=? AND phase='sending' AND attempts=? AND due_at=?",
            Args::new().text(phase).text(outcome).int(Utc::now().timestamp()+delay.copied().unwrap_or(0)).int(id).int(attempts+1).int(now+60)).await?;
        Ok(true)
    }
}

impl AppState {
    pub async fn hooks_status(&self) -> Result<Value> {
        let db = self.repo.db();
        let mut targets: BTreeMap<String, Vec<String>> = self
            .hooks
            .targets
            .keys()
            .map(|k| (k.clone(), vec![]))
            .collect();
        let mut stale = vec![];
        for row in db
            .fetch_all(
                "SELECT * FROM hook_subscriptions ORDER BY destination,topic",
                Args::new(),
            )
            .await?
        {
            let name = get_str(&row, "destination")?;
            let topic = get_str(&row, "topic")?;
            let binding = get_str(&row, "binding")?;
            if self
                .hooks
                .targets
                .get(&name)
                .is_some_and(|t| t.binding() == binding && t.allows(&topic))
            {
                targets.entry(name).or_default().push(topic);
            } else {
                stale.push(json!({"destination":name,"topic":topic}))
            }
        }
        let mut log = vec![];
        for row in db
            .fetch_all(
                "SELECT * FROM hook_deliveries ORDER BY id DESC LIMIT 100",
                Args::new(),
            )
            .await?
        {
            log.push(
                json!({"id":get_i64(&row,"id")?,"destination":get_str(&row,"destination")?,
                "topic":get_str(&row,"topic")?,"attempts":get_i64(&row,"attempts")?,
                "phase":get_str(&row,"phase")?,"outcome":get_str(&row,"outcome")?,
                "created_at":get_i64(&row,"created_at")?,"due_at":get_i64(&row,"due_at")?}),
            );
        }
        let allowed: BTreeMap<_, _> = self
            .hooks
            .targets
            .iter()
            .map(|(k, t)| (k, TOPICS.iter().filter(|v| t.allows(v)).collect::<Vec<_>>()))
            .collect();
        Ok(
            json!({"allowed":allowed,"topics":TOPICS,"targets":targets,"stale":stale,"deliveries":log}),
        )
    }

    pub async fn subscribe(
        &self,
        actor: i64,
        dest: &str,
        topic: &str,
        enabled: bool,
    ) -> Result<Value> {
        self.hooks.set(&self.repo, dest, topic, enabled).await?;
        self.audit_detail(
            "hook.subscription",
            Some(actor),
            dest,
            json!({"topic":topic,"enabled":enabled}),
            None,
        )
        .await;
        Ok(json!({"ok":true}))
    }
    pub async fn retry_hook(&self, actor: i64, id: i64) -> Result<Value> {
        let db = self.repo.db();
        let r=db.fetch_optional("SELECT s.destination,s.binding,s.topic FROM hook_subscriptions s JOIN hook_deliveries d ON d.generation=s.generation WHERE d.id=? AND d.phase='failed'",Args::new().int(id)).await?.ok_or_else(||AppError::Conflict("仅可重试订阅仍有效的失败记录".into()))?;
        let topic = get_str(&r, "topic")?;
        let binding = get_str(&r, "binding")?;
        if !self
            .hooks
            .targets
            .get(&get_str(&r, "destination")?)
            .is_some_and(|t| t.binding() == binding && t.allows(&topic))
        {
            return Err(invalid());
        }
        if db.execute("UPDATE hook_deliveries SET phase='pending',attempts=0,due_at=?,outcome='' WHERE id=? AND phase='failed' AND EXISTS (SELECT 1 FROM hook_subscriptions s WHERE s.generation=hook_deliveries.generation)",Args::new().int(Utc::now().timestamp()).int(id)).await?!=1{
            return Err(AppError::Conflict("投递状态已变更".into()))
        }
        self.audit_detail("hook.retry", Some(actor), id.to_string(), json!({}), None)
            .await;
        Ok(json!({"ok":true}))
    }
}

/// Run in the existing background task group, independent of upload latency.
pub async fn worker(s: std::sync::Arc<AppState>) {
    let mut last_cleanup = 0;
    loop {
        let now = Utc::now().timestamp();
        if now - last_cleanup >= 3600 {
            let result=s.repo.db().execute("DELETE FROM hook_deliveries WHERE phase IN ('delivered','failed','cancelled') AND created_at<?",Args::new().int(now-30*86400)).await;
            if s.repo.db().execute("UPDATE hook_deliveries SET phase='cancelled' WHERE phase IN ('pending','sending') AND NOT EXISTS (SELECT 1 FROM hook_subscriptions s WHERE s.generation=hook_deliveries.generation)",Args::new()).await.is_err(){
                tracing::warn!("Webhook 过期订阅清理失败");
            }
            if result.is_err() {
                tracing::warn!("Webhook 历史清理失败");
            }
            last_cleanup = now;
        }
        match s.hooks.deliver_one(&s.repo).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(_) => tracing::warn!("Webhook 队列暂时不可用"),
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

#[cfg(test)]
mod tests;
