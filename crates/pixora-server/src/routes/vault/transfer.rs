//! Fixed FTP(S) and OpenSSH SFTP adapters. No command or key path from the UI.
use super::*;
use std::{
    io::Write,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
#[derive(Debug, thiserror::Error)]
#[error("no remote index")]
pub struct MissingIndex;
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Transfer {
    pub protocol: String,
    pub host: String,
    port: u16,
    folder: String,
    user: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub password: String,
}
fn safe(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        && !s.contains("..")
}
impl Transfer {
    fn validate(&self) -> Result<()> {
        ensure!(
            matches!(self.protocol.as_str(), "sftp" | "ftp" | "ftps")
                && self.port != 0
                && safe(&self.host)
                && safe(&self.user)
        );
        ensure!(
            self.folder.len() <= 256
                && (self.folder.is_empty() || self.folder.split('/').all(safe))
        );
        ensure!(self.password.len() <= 512 && !self.password.chars().any(|c| c.is_control()));
        Ok(())
    }
    pub async fn load(s: &AppState) -> Result<Option<Self>> {
        let value = s.settings.string("vault.transfer", "").await?;
        if value.is_empty() {
            return Ok(None);
        }
        let c: Self = serde_json::from_slice(&archive::open(s, value.as_bytes())?)?;
        c.validate()?;
        Ok(Some(c))
    }
    pub async fn save(s: &AppState, mut cfg: Option<Self>) -> Result<()> {
        let value = if let Some(c) = cfg.as_mut() {
            c.validate()?;
            if c.protocol == "sftp" {
                c.password.clear()
            } else if c.password.is_empty() {
                let old = Self::load(s).await?.context("missing password")?;
                ensure!(
                    old.host == c.host
                        && old.user == c.user
                        && old.port == c.port
                        && old.protocol == c.protocol
                );
                c.password = old.password;
            }
            String::from_utf8(archive::seal(s, &serde_json::to_vec(&c)?)?)?
        } else {
            String::new()
        };
        s.settings.set("vault.transfer", &value).await?;
        Ok(())
    }
    pub async fn run(&self, name: &str, upload: Option<Vec<u8>>, limit: usize) -> Result<Vec<u8>> {
        let (c, name) = (self.clone(), name.to_string());
        tokio::task::spawn_blocking(move || c.execute(&name, upload, limit)).await?
    }
    fn execute(&self, name: &str, upload: Option<Vec<u8>>, limit: usize) -> Result<Vec<u8>> {
        self.validate()?;
        ensure!(safe(name));
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("payload");
        let put = upload.is_some();
        if let Some(bytes) = upload {
            std::fs::write(&path, bytes)?;
        }
        let (mut cmd, input) = if self.protocol == "sftp" {
            let mut c = Command::new("sftp");
            c.args([
                "-F",
                "none",
                "-b",
                "-",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oConnectTimeout=15",
                "-oClearAllForwardings=yes",
                "-P",
                &self.port.to_string(),
                &format!("{}@{}", self.user, self.host),
            ]);
            let mut script = String::new();
            for dir in self
                .folder
                .split('/')
                .filter(|v| !v.is_empty())
                .chain(["pixora-vault"])
            {
                if put {
                    script.push_str(&format!("-mkdir {dir}\n"));
                }
                script.push_str(&format!("cd {dir}\n"));
            }
            script.push_str(&if put {
                format!("put payload {name}\n")
            } else {
                format!("get {name} payload\n")
            });
            (c, script)
        } else {
            let mut c = Command::new("curl");
            c.args([
                "-q",
                "--config",
                "-",
                "--fail",
                "--silent",
                "--proto",
                "=ftp",
                "--connect-timeout",
                "15",
                "--max-time",
                "180",
                "--ftp-skip-pasv-ip",
            ]);
            if self.protocol == "ftps" {
                c.arg("--ssl-reqd");
            }
            if put {
                c.args(["--ftp-create-dirs", "--upload-file", "payload"]);
            } else {
                c.args(["--output", "payload", "--max-filesize", &limit.to_string()]);
            }
            let folder = if self.folder.is_empty() {
                String::new()
            } else {
                format!("{}/", self.folder)
            };
            c.arg(format!(
                "ftp://{}:{}/{}pixora-vault/{name}",
                self.host, self.port, folder
            ));
            let password = self.password.replace('\\', "\\\\").replace('"', "\\\"");
            (c, format!("user = \"{}:{password}\"\n", self.user))
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let diagnostic = tmp.path().join("status");
        let mut child = cmd
            .current_dir(tmp.path())
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(&diagnostic)?)
            .spawn()?;
        let start = Instant::now();
        let written = child
            .stdin
            .take()
            .context("stdin")?
            .write_all(input.as_bytes());
        loop {
            if let Some(status) = child.try_wait()? {
                if !status.success() && !put && name == "versions.pxi" {
                    let message = std::fs::read_to_string(&diagnostic)
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if status.code() == Some(78)
                        || (self.protocol == "sftp"
                            && message.contains("versions.pxi")
                            && (message.contains("no such file") || message.contains("not found")))
                    {
                        return Err(MissingIndex.into());
                    }
                }
                ensure!(status.success());
                break;
            }
            if start.elapsed() > Duration::from_secs(190)
                || (!put && path.metadata().is_ok_and(|f| f.len() > limit as u64))
            {
                let _ = child.kill();
                let _ = child.wait();
                anyhow::bail!("transfer exceeded limit");
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        written?;
        if put {
            return Ok(vec![]);
        }
        ensure!(path.metadata()?.len() <= limit as u64);
        Ok(std::fs::read(path)?)
    }
}
