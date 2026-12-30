//! Pixora 单二进制入口。
//!
//! 启动顺序：日志 → 配置 → 数据库（连接 + 迁移）→ 存储驱动装配 → 后台任务 → 监听。
//! 输出一行启动摘要把关键事实写清楚（数据目录、数据库、驱动、监听地址、主密钥来源），
//! 排障时第一眼看的就是它。
//!
//! 用 `mimalloc` 换掉系统分配器：图床频繁申请释放缓冲区，glibc 的 malloc
//! 在长时间运行后容易碎片化，换分配器能把常驻内存再压一截（设计稿的建议）。

#![recursion_limit = "256"]

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

mod app;
mod assets;
mod direct;
mod http;
mod routes;

use std::sync::Arc;

use pixora_core::{AppState, Config};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    // 容器 HEALTHCHECK 用的轻量探活：连一次 /healthz，成功就退 0。
    // 不建数据库连接池，也不装日志框架，开销可忽略。
    if std::env::args().any(|arg| arg == "--health-probe") {
        std::process::exit(health_probe().await);
    }

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            // 配置错就别装日志框架了，直接把原因打到 stderr
            eprintln!("Pixora 启动失败：{err}");
            std::process::exit(2);
        }
    };

    init_tracing(&config.log_level);

    if let Err(err) = run(config).await {
        tracing::error!(error = %err, "服务异常退出");
        std::process::exit(1);
    }
}

async fn run(config: Config) -> Result<(), Box<dyn std::error::Error>> {
    let bind = config.bind;
    let data_dir = config.data_dir.clone();
    let db_driver = config.db_driver;
    let key_source = config.key_source.describe();
    let weak_key = config.key_source.is_weak_setup();
    let base_url_missing = config.base_url.is_none();
    let web_dir = config.web_dir.clone();

    let mut state = AppState::bootstrap(config.clone()).await?;

    // 后台任务：API 与 Worker 同进程，不引入 Redis 或独立 worker 容器
    if std::env::args().any(|a| a == "--recover-admin") {
        return recover_admin(&state).await;
    }

    if routes::vault::apply_pending(&state).await.map_err(std::io::Error::other)? {
        state.repo.db().close().await;
        state = AppState::bootstrap(config).await?;
    }
    let scheduler = state.clone();
    tokio::spawn(async move {
        loop {
            if let Err(err) = routes::vault::tick(&scheduler).await {
                tracing::warn!(%err, "后台任务检查失败");
            }
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    });
    let tasks = pixora_queue::spawn(state.clone(), pixora_queue::QueueConfig::default());

    let maintenance = state.clone();
    tokio::spawn(async move {
        loop {
            if let Err(err) = routes::teams::expire(&maintenance).await {
                tracing::warn!(%err,"团队回收失败")
            }
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
        }
    });
    let app = app::build(state.clone());

    let listener = tokio::net::TcpListener::bind(bind).await?;
    let local_addr = listener.local_addr()?;

    let asset_note = match web_dir.as_ref() {
        Some(dir) => format!("读盘：{}", dir.display()),
        None if assets::embedded_available() => "已嵌入二进制".to_string(),
        None => "缺失（前端还没构建？）".to_string(),
    };

    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        listen = %local_addr,
        data_dir = %data_dir.display(),
        db = db_driver.dialect().as_str(),
        storage_default = %state
            .storage
            .registry()
            .default_key()
            .unwrap_or_else(|| "未装配".into()),
        master_key = %key_source,
        web = %asset_note,
        "Pixora 已启动"
    );

    if base_url_missing {
        tracing::warn!(
            "未设置 PIXORA_BASE_URL：直链会按请求推断；反向代理场景下必须显式设置，否则直链地址是错的"
        );
    }
    if weak_key {
        tracing::warn!(
            "主密钥是自动生成的（{}）：单机自托管够用，生产环境建议改用 PIXORA_MASTER_KEY 注入并纳入备份",
            key_source
        );
    }

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    // 停掉后台任务：给它们一点时间把手上的活收尾
    for task in tasks {
        task.abort();
    }
    state.shutdown().await;
    tracing::info!("Pixora 已停止");
    Ok(())
}

/// 探活：读 `PIXORA_BIND` 拼出本地探测地址，请求 `/healthz`。
async fn health_probe() -> i32 {
    let bind = std::env::var("PIXORA_BIND").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let (host, port) = match bind.rsplit_once(':') {
        Some((host, port)) => (host.to_string(), port.to_string()),
        None => ("127.0.0.1".to_string(), "8080".to_string()),
    };
    // 监听 0.0.0.0 / [::] 时探本地回环
    let host = if host.is_empty() || host == "0.0.0.0" || host == "[::]" || host == "::" {
        "127.0.0.1".to_string()
    } else {
        host
    };
    let url = format!("http://{host}:{port}/healthz");

    match tokio::time::timeout(std::time::Duration::from_secs(3), reqwest::get(&url)).await {
        Ok(Ok(response)) if response.status().is_success() => 0,
        _ => 1,
    }
}

/// 等 Ctrl+C 或 SIGTERM。容器里 `docker stop` 发的是后者。
async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.expect("无法监听 Ctrl+C");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("无法监听 SIGTERM")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => tracing::info!("收到中断信号，正在停止"),
        _ = terminate => tracing::info!("收到终止信号，正在停止"),
    }
}

fn init_tracing(level: &str) {
    let filter = EnvFilter::try_from_default_env()
        .or_else(|_| EnvFilter::try_new(level))
        .unwrap_or_else(|_| EnvFilter::new("info"));

    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();
}

/// 让集成测试与外部工具复用路由装配。
#[allow(dead_code)]
pub fn router(state: Arc<AppState>) -> axum::Router {
    app::build(state)
}

async fn recover_admin(state: &AppState) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::IsTerminal;
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Err("只允许在服务器交互式终端恢复".into());
    }
    let uid = state.install_admin_uid().await?.ok_or("未找到安装管理员")?;
    let u = state
        .repo
        .find_user_by_uid(&uid)
        .await?
        .ok_or("安装管理员不存在")?;
    println!(
        "即将重置安装管理员密码、双重验证和设备保护，并撤销所有会话与令牌。输入 RECOVER {uid} 确认"
    );
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    if line.trim() != format!("RECOVER {uid}") {
        return Err("已取消".into());
    }
    let password = reset_install_account(state, &uid).await?;
    println!(
        "登录邮箱 {}，一次显示的临时密码 {password}。登录后立即修改密码并重新配置安全保护。",
        u.email
    );
    Ok(())
}

async fn reset_install_account(
    state: &AppState,
    uid: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    if state.install_admin_uid().await?.as_deref() != Some(uid) {
        return Err("仅允许恢复安装管理员".into());
    }
    let u = state
        .repo
        .find_user_by_uid(uid)
        .await?
        .ok_or("安装管理员不存在")?;
    let password = format!("Px9!{}", pixora_crypto::token::random_hex(20)?);
    let hash = state.hash_password(&password).await?;
    let db = state.repo.db();
    let mut tx = db.pool().begin().await?;
    if sqlx::query(&db.sql("UPDATE users SET role='admin',status='active',status_reason=NULL,password_hash=?,totp_secret=NULL,totp_enabled=0,login_fail_count=0,locked_until=NULL,must_change_password=1 WHERE id=? AND uid=?"))
        .bind(hash).bind(u.id).bind(uid).execute(&mut *tx).await?.rows_affected()!=1{return Err("恢复目标已变化".into())}
    for table in ["sessions", "recovery_codes", "api_tokens"] {
        sqlx::query(&db.sql(&format!("DELETE FROM {table} WHERE user_id=?")))
            .bind(u.id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(&db.sql("DELETE FROM email_verifications WHERE email=?"))
        .bind(&u.email)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state
        .settings
        .set_bool(&routes::pref_key_new_device_guard(uid), false)
        .await?;
    state
        .audit_detail(
            "admin.recovery",
            Some(u.id),
            uid,
            serde_json::json!({}),
            None,
        )
        .await;
    Ok(password)
}
