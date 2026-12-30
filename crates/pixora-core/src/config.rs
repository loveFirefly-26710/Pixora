//! 运行时配置：全部来自环境变量。
//!
//! 存储路径这类配置刻意只走环境变量，界面上只读展示（ADR-0003）。理由在
//! 设计稿里写得明白：容器里的挂载点改不了，改了也写不进去；而配置文件一旦
//! 可写，就等于给了一个远程改服务器目录的入口。
//!
//! 两个容易踩的点也在设计稿里点过名：
//!   - `PIXORA_BASE_URL` 在反向代理后面必须显式设置，否则自动探测出来的是容器内网地址，直链全错；
//!   - `PIXORA_TRUST_PROXY` 只信最靠近服务端的那一层，设成不限制等于让客户端
//!     伪造 `X-Forwarded-For` 绕过 IP 黑名单。

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use pixora_crypto::MasterKey;
use pixora_repo::DbDriver;

use crate::error::{AppError, Result};

/// 会话 Cookie 的 `SameSite`。
///
/// 前后端同源部署，默认 `Lax`：站内导航会带 Cookie，跨站请求不带。
/// 需要更严格时可以在环境变量里选 `strict`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SameSite {
    Lax,
    Strict,
}

impl SameSite {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "lax" => Some(Self::Lax),
            "strict" => Some(Self::Strict),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Lax => "Lax",
            Self::Strict => "Strict",
        }
    }
}

/// 主密钥的来源，界面上要如实展示给管理员看。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeySource {
    /// 来自 `PIXORA_MASTER_KEY`
    Env,
    /// 来自 `PIXORA_MASTER_KEY_FILE`
    File(PathBuf),
    /// 首次启动自动生成并写入 `{data_dir}/master.key`
    Generated(PathBuf),
    /// 还没有（未安装且未生成）
    Missing,
}

impl KeySource {
    pub fn describe(&self) -> String {
        match self {
            KeySource::Env => "环境变量 PIXORA_MASTER_KEY".into(),
            KeySource::File(path) => format!("密钥文件 {}", path.display()),
            KeySource::Generated(path) => {
                format!("首次启动自动生成，已写入 {}", path.display())
            }
            KeySource::Missing => "未配置".into(),
        }
    }

    /// 安全提示：自动生成的密钥文件适合单机自托管，但不是最稳的做法。
    pub fn is_weak_setup(&self) -> bool {
        matches!(self, KeySource::Generated(_))
    }
}

#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub db_driver: DbDriver,
    pub db_dsn: String,
    pub db_max_connections: u32,
    pub data_dir: PathBuf,
    pub master_key: Option<MasterKey>,
    pub key_source: KeySource,
    /// 安装口令：环境变量、`{data_dir}/install.token` 或首次启动自动生成。
    /// 未安装时所有 `/install/*` 接口都要求它，避免公网实例被人抢先接管。
    pub install_token: String,
    pub install_token_source: String,
    pub workers: usize,
    /// 显式配的站点地址；为空时由请求头推断
    pub base_url: Option<String>,
    /// 可信代理层数。0 表示不信任任何转发头。
    pub trust_proxy: usize,
    /// 前端产物目录：给了就读盘（前端联调方便），否则用嵌进二进制的版本
    pub web_dir: Option<PathBuf>,
    /// 本地音乐目录（容器内路径）。设置后覆盖后台填的本地目录；
    /// Docker 部署靠它把宿主机目录挂进容器后再交给应用。
    pub music_dir: Option<PathBuf>,
    /// Caddy / Nginx 的 X-Accel-Redirect 前缀，配了就让内核直接发文件
    pub accel_prefix: Option<String>,
    /// Cookie 是否带 Secure。默认按 base_url 是否 https 决定。
    pub secure_cookies: bool,
    pub log_level: String,
    /// 会话 Cookie 的 `SameSite`。前后端同源部署，默认 `Lax`。
    pub samesite: SameSite,
}

// 只列出排障需要的非敏感字段。DSN、安装口令和主密钥不得出现在 Debug 中。
impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("bind", &self.bind)
            .field("db_driver", &self.db_driver)
            .field("secure_cookies", &self.secure_cookies)
            .finish_non_exhaustive()
    }
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let db_driver = match env("PIXORA_DB_DRIVER") {
            Some(raw) => DbDriver::parse(&raw)?,
            None => DbDriver::Sqlite,
        };

        let db_dsn = match env("PIXORA_DB_DSN") {
            Some(dsn) => dsn,
            None => {
                // 没给 DSN 就落到数据目录里的单文件库——单机自托管的默认姿态
                let data_dir = env("PIXORA_DATA_DIR").unwrap_or_else(|| "./data".into());
                format!("{}/pixora.db", data_dir.trim_end_matches(['/', '\\']))
            }
        };

        let data_dir = PathBuf::from(env("PIXORA_DATA_DIR").unwrap_or_else(|| "./data".into()));

        // 首次启动要先有数据目录，显式配置的外部密钥路径仍由部署方管理。
        std::fs::create_dir_all(&data_dir).map_err(|err| {
            AppError::Config(format!(
                "无法建立数据目录，请检查 PIXORA_DATA_DIR 及权限。{err}"
            ))
        })?;
        let (master_key, key_source) = load_master_key(&data_dir)?;
        let (install_token, install_token_source) = load_install_token(&data_dir)?;

        let bind = env("PIXORA_BIND")
            .unwrap_or_else(|| "0.0.0.0:8080".into())
            .parse()
            .map_err(|err| AppError::Config(format!("PIXORA_BIND 不是合法的监听地址：{err}")))?;

        let workers = env("PIXORA_WORKERS")
            .and_then(|raw| raw.parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or_else(default_workers);

        let trust_proxy = env("PIXORA_TRUST_PROXY")
            .and_then(|raw| raw.parse::<usize>().ok())
            .unwrap_or(1);

        let base_url = env("PIXORA_BASE_URL").map(|raw| raw.trim_end_matches('/').to_string());
        let secure_cookies = match env("PIXORA_SECURE_COOKIES") {
            Some(raw) => matches!(raw.to_ascii_lowercase().as_str(), "1" | "true" | "yes"),
            None => base_url
                .as_deref()
                .map(|url| url.starts_with("https://"))
                .unwrap_or(false),
        };

        let db_max_connections = env("PIXORA_DB_MAX_CONNECTIONS")
            .and_then(|raw| raw.parse::<u32>().ok())
            .unwrap_or(if db_driver == DbDriver::Sqlite { 4 } else { 10 });

        let samesite = match env("PIXORA_COOKIE_SAMESITE") {
            Some(raw) => SameSite::parse(&raw).ok_or_else(|| {
                AppError::Config(format!(
                    "PIXORA_COOKIE_SAMESITE 只认 lax / strict，收到的是：{raw}"
                ))
            })?,
            None => SameSite::Lax,
        };

        Ok(Self {
            bind,
            db_driver,
            db_dsn,
            db_max_connections,
            data_dir,
            master_key,
            key_source,
            install_token,
            install_token_source,
            workers,
            base_url,
            trust_proxy,
            web_dir: env("PIXORA_WEB_DIR").map(PathBuf::from),
            music_dir: env("PIXORA_MUSIC_DIR")
                .map(|raw| raw.trim().to_string())
                .filter(|raw| !raw.is_empty())
                .map(PathBuf::from),
            accel_prefix: env("PIXORA_ACCEL_PREFIX"),
            secure_cookies,
            log_level: env("RUST_LOG").unwrap_or_else(|| "info".into()),
            samesite,
        })
    }

    /// Cookie 是否带 `Secure`。
    pub fn cookie_secure(&self) -> bool {
        self.secure_cookies
    }

    /// 加密用的主密钥。需要加密凭据时调用——安装了之后一定拿得到，
    /// 因为在服务启动阶段就会把密钥文件准备好。
    pub fn require_master_key(&self) -> Result<&MasterKey> {
        self.master_key.as_ref().ok_or_else(|| {
            AppError::Config("缺少主密钥：请设置 PIXORA_MASTER_KEY 或让服务自动生成密钥文件".into())
        })
    }

    /// 兜底地址：没有配 base_url 时用请求推断（仅用于开发环境）。
    pub fn fallback_base_url(&self) -> String {
        format!("http://{}", self.bind)
    }

    pub fn upload_prefix_note(&self) -> String {
        format!(
            "数据目录来自环境变量 PIXORA_DATA_DIR（{}），界面上只读展示",
            self.data_dir.display()
        )
    }
}

fn default_workers() -> usize {
    std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(2)
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 主密钥的加载顺序：环境变量 → 密钥文件 → 自动生成到数据目录。
///
/// 自动生成这一步是为了让「一条命令起服务」这件事真的成立：
/// 没有它，首次启动就没有密钥可用，安装向导里的 SMTP 密码就存不进去。
/// 生成的同时会把来源记下来，界面上如实告诉管理员当前用的是哪种方式。
fn load_master_key(data_dir: &Path) -> Result<(Option<MasterKey>, KeySource)> {
    if let Some(raw) = env("PIXORA_MASTER_KEY") {
        let key = MasterKey::parse(&raw)?;
        return Ok((Some(key), KeySource::Env));
    }

    let key_path = env("PIXORA_MASTER_KEY_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join("master.key"));

    load_or_create_master_key(&key_path)
}

/// 独占创建，不覆盖另一进程已经写入的文件。Unix 在创建时就限制为属主可读写。
fn write_new_secret(path: &Path, value: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(value.as_bytes())?;
    file.sync_all()
}

fn read_secret_file(path: &Path) -> std::io::Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(value) if value.trim().is_empty() => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "文件为空，请检查挂载及备份",
        )),
        Ok(value) => Ok(Some(value.trim().to_owned())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn load_or_create_master_key(key_path: &Path) -> Result<(Option<MasterKey>, KeySource)> {
    let read = || {
        read_secret_file(key_path)
            .map_err(|err| AppError::Config(format!("读取主密钥文件失败，请检查挂载和权限。{err}")))
    };
    let existing = |raw: String| -> Result<_> {
        Ok((
            Some(MasterKey::parse(&raw)?),
            KeySource::File(key_path.to_owned()),
        ))
    };
    if let Some(raw) = read()? {
        return existing(raw);
    }
    let key = MasterKey::generate()?;
    match write_new_secret(key_path, &key.to_hex()) {
        Ok(()) => {
            tracing::warn!(
                path = %key_path.display(),
                "已生成主密钥文件，请限制读取权限并单独备份"
            );
            Ok((Some(key), KeySource::Generated(key_path.to_owned())))
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let raw = read()?.ok_or_else(|| {
                AppError::Config("主密钥文件在启动期间发生变化，请检查后重试".into())
            })?;
            existing(raw)
        }
        Err(err) => {
            // 临时密钥加密的数据在重启后无法解密。沿用无主密钥模式，禁止写入新凭据。
            tracing::error!(error = %err, "主密钥无法保存，已停用需要主密钥的操作。请检查文件权限或配置 PIXORA_MASTER_KEY");
            Ok((None, KeySource::Missing))
        }
    }
}

/// 已安装实例不会再使用安装口令。只读部署没有该文件时，仍可启动已安装的站点。
fn load_install_token(data_dir: &Path) -> Result<(String, String)> {
    if let Some(raw) = env("PIXORA_INSTALL_TOKEN") {
        return Ok((raw, "环境变量 PIXORA_INSTALL_TOKEN".into()));
    }
    let path = data_dir.join("install.token");
    match load_or_create_install_token(&path) {
        Ok(token) => Ok((token, "数据目录的 install.token".into())),
        Err(err) => {
            tracing::warn!(error = %err, "安装口令不可用。首次安装请配置 PIXORA_INSTALL_TOKEN 或检查数据目录权限");
            Ok((String::new(), "不可用".into()))
        }
    }
}

fn load_or_create_install_token(path: &Path) -> Result<String> {
    let read = || {
        read_secret_file(path).map_err(|err| AppError::Config(format!("读取安装口令失败。{err}")))
    };
    if let Some(token) = read()? {
        return Ok(token);
    }
    let token = pixora_crypto::token::new_csrf_token()?;
    match write_new_secret(path, &token) {
        Ok(()) => Ok(token),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => read()?
            .ok_or_else(|| AppError::Config("安装口令文件在启动期间发生变化，请检查后重试".into())),
        Err(err) => Err(AppError::Config(format!("安装口令无法保存。{err}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_reuses_credentials_and_create_never_replaces_them() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("master.key");
        let (key, source) = load_or_create_master_key(&path).unwrap();
        assert!(matches!(source, KeySource::Generated(_)));
        let first = key.unwrap().to_hex();
        assert_eq!(
            write_new_secret(&path, "replacement").unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        let (reloaded, source) = load_or_create_master_key(&path).unwrap();
        assert!(matches!(source, KeySource::File(_)));
        assert!(first == reloaded.unwrap().to_hex());

        let token_path = dir.path().join("install.token");
        let token = load_or_create_install_token(&token_path).unwrap();
        assert!(!token.is_empty());
        assert!(token == load_or_create_install_token(&token_path).unwrap());
        #[cfg(unix)]
        for file in [path, token_path] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(file).unwrap().permissions().mode() & 0o077,
                0
            );
        }
    }

    #[test]
    fn credentials_are_not_replaced_if_empty_or_unwritable() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty");
        std::fs::write(&empty, "").unwrap();
        assert!(load_or_create_install_token(&empty).is_err());
        assert!(load_or_create_master_key(&empty).is_err());
        assert_eq!(std::fs::metadata(&empty).unwrap().len(), 0);
        let missing = dir.path().join("not-mounted/secret");
        assert!(load_or_create_install_token(&missing).is_err());
        let (key, source) = load_or_create_master_key(&missing).unwrap();
        assert!(key.is_none());
        assert!(matches!(source, KeySource::Missing));
    }

    #[test]
    fn config_debug_excludes_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = crate::tests_support::test_config(&dir);
        config.db_dsn = "private-database-address".into();
        let log = format!("{config:?}");
        assert!(!log.contains(&config.install_token));
        assert!(!log.contains(&config.db_dsn));
        assert!(!log.contains(&config.master_key.unwrap().to_hex()));
    }

    #[tokio::test]
    async fn an_uninstalled_site_requires_a_usable_install_token() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = crate::tests_support::test_config(&dir);
        config.install_token.clear();
        let result = crate::AppState::bootstrap(config).await;
        assert!(
            matches!(result, Err(AppError::Config(message)) if message.contains("PIXORA_INSTALL_TOKEN"))
        );
    }

    #[test]
    fn key_source_descriptions_are_honest() {
        assert!(KeySource::Env.describe().contains("PIXORA_MASTER_KEY"));
        assert!(!KeySource::Env.is_weak_setup());
        assert!(KeySource::Generated(PathBuf::from("/data/master.key")).is_weak_setup());
        assert_eq!(KeySource::Missing.describe(), "未配置");
    }

    #[test]
    fn samesite_parses_lax_and_strict() {
        assert_eq!(SameSite::parse("lax"), Some(SameSite::Lax));
        assert_eq!(SameSite::parse("STRICT"), Some(SameSite::Strict));
        assert_eq!(SameSite::parse("none"), None);
        assert_eq!(SameSite::parse("sometimes"), None);
    }
}
