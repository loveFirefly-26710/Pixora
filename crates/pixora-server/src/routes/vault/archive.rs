//! Immutable, authenticated records. Snapshots share blocks; independent backups
//! have a private namespace and can be exported without an earlier generation.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

pub const CHUNK: usize = 2 * 1024 * 1024;
const MAGIC: &[u8] = b"PIXORA-BACKUP-1\n";
pub const MAX_MANIFEST: usize = 64 * 1024 * 1024;
pub const MAX_BLOCK: usize = CHUNK * 2;

#[derive(Serialize, Deserialize, Clone)]
pub struct Manifest {
    pub id: String,
    pub time: i64,
    pub job: String,
    pub dialect: String,
    pub bytes: u64,
    pub added: u64,
    pub rows: u64,
    pub tables: BTreeMap<String, Vec<String>>,
    pub blocks: BTreeSet<String>,
    // An authenticated map of immutable image hashes to their ordered block
    // references. Older snapshots have no map and are still fully restorable.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub media: BTreeMap<String, Vec<String>>,
    #[serde(skip)]
    paced_bytes: u64,
}
pub fn valid_hex(id: &str, len: usize) -> bool {
    id.len() == len
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
pub fn digest(data: &[u8]) -> String {
    pixora_crypto::hash::sha256_hex(data)
}
pub fn root(s: &AppState) -> PathBuf {
    s.config.data_dir.join("vault")
}
pub async fn atomic(path: PathBuf, data: &[u8]) -> Result<()> {
    let tmp = tempfile::NamedTempFile::new_in(path.parent().context("directory")?)?;
    let mut out = fs::File::from_std(tmp.reopen()?);
    out.write_all(data).await?;
    out.sync_all().await?;
    drop(out);
    tmp.persist(path)?;
    Ok(())
}
pub fn seal(s: &AppState, data: &[u8]) -> Result<Vec<u8>> {
    Ok(s.config.require_master_key()?.encrypt(data)?.into_bytes())
}
pub fn open(s: &AppState, data: &[u8]) -> Result<Vec<u8>> {
    Ok(s.config
        .require_master_key()?
        .decrypt(std::str::from_utf8(data)?)?)
}
impl Manifest {
    pub fn new(s: &AppState, job: &str) -> Result<Self> {
        Ok(Self {
            id: pixora_crypto::token::random_hex(16)?,
            time: Utc::now().timestamp_millis(),
            job: job.into(),
            dialect: s.repo.db().dialect().as_str().into(),
            bytes: 0,
            added: 0,
            rows: 0,
            tables: BTreeMap::new(),
            blocks: BTreeSet::new(),
            media: BTreeMap::new(),
            paced_bytes: 0,
        })
    }
    pub fn summary(&self) -> Value {
        json!({"id":self.id,"time":self.time,"job":self.job,"bytes":self.bytes,"added":self.added,"rows":self.rows})
    }
    pub fn full(&self) -> bool {
        self.job.starts_with("site-")
    }
    pub fn records(&self) -> bool {
        !self.full() && !self.job.starts_with("db-")
    }
    pub fn block(&self, hash: &str) -> String {
        if self.job.ends_with("-snapshot") {
            format!("{hash}.blk")
        } else {
            format!("{}-{hash}.blk", self.id)
        }
    }
    pub fn name(&self) -> String {
        format!("{}.pxm", self.id)
    }
    pub fn encode(&self, s: &AppState) -> Result<Vec<u8>> {
        let mut data = MAGIC.to_vec();
        serde_json::to_writer(&mut data, self)?;
        let sealed = seal(s, &data)?;
        ensure!(sealed.len() <= MAX_MANIFEST);
        Ok(sealed)
    }
    pub fn decode(s: &AppState, raw: &[u8]) -> Result<Self> {
        let data = open(s, raw)?;
        let m: Self = serde_json::from_slice(data.strip_prefix(MAGIC).context("signature")?)?;
        ensure!(valid_hex(&m.id, 32) && JOBS.contains(&m.job.as_str()));
        ensure!(m.blocks.iter().all(|key| valid_hex(key, 64)));
        ensure!(m
            .tables
            .values()
            .flatten()
            .all(|key| m.blocks.contains(key)));
        ensure!(
            m.media
                .iter()
                .all(|(hash, parts)| valid_hex(hash, 64)
                    && parts.iter().all(|h| m.blocks.contains(h)))
        );
        let expected = database::tables(&m.job);
        ensure!(
            expected.len() == m.tables.len() && expected.iter().all(|t| m.tables.contains_key(*t))
        );
        Ok(m)
    }
    pub async fn load(s: &AppState, id: &str) -> Result<Self> {
        ensure!(valid_hex(id, 32));
        let m = Self::decode(s, &fs::read(root(s).join(format!("{id}.pxm"))).await?)?;
        ensure!(m.id == id);
        Ok(m)
    }
    pub async fn publish(&self, s: &AppState) -> Result<()> {
        atomic(root(s).join(self.name()), &self.encode(s)?).await
    }
    // A single job is allowed at a time. After each MiB, deliberately leave
    // time for interactive requests, including in a fast in-memory deployment.
    async fn pace(&mut self, bytes: u64) {
        self.paced_bytes += bytes;
        if self.paced_bytes >= 1024 * 1024 {
            let ms = self.paced_bytes * 1000 / (32 * 1024 * 1024);
            self.paced_bytes = 0;
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
    }
    pub async fn reuse(
        &mut self,
        s: &AppState,
        previous: &Manifest,
        sha: &str,
        size: u64,
    ) -> Result<bool> {
        let Some(parts) = previous.media.get(sha) else {
            return Ok(false);
        };
        let mut actual = 0;
        for key in parts {
            // Authenticate every referenced block exactly once and fall back
            // to the source if a block is damaged or missing.
            let Ok(data) = previous.read(s, key).await else {
                return Ok(false);
            };
            actual += data.len() as u64;
            self.pace(data.len() as u64).await;
        }
        ensure!(actual == size, "snapshot image size");
        self.blocks.extend(parts.iter().cloned());
        self.bytes += actual;
        self.media.insert(sha.to_string(), parts.clone());
        Ok(true)
    }
    pub async fn add(&mut self, s: &AppState, bytes: &[u8]) -> Result<String> {
        ensure!(bytes.len() <= CHUNK);
        let hash = digest(bytes);
        self.bytes += bytes.len() as u64;
        self.pace(bytes.len() as u64).await;
        if self.blocks.insert(hash.clone()) {
            let path = root(s).join(self.block(&hash));
            if !self.job.ends_with("-snapshot") || self.read(s, &hash).await.is_err() {
                let key = s.config.require_master_key()?.clone();
                let plain = bytes.to_vec();
                let sealed = tokio::task::spawn_blocking(move || key.encrypt(&plain))
                    .await??
                    .into_bytes();
                atomic(path.clone(), &sealed).await?;
                // Compare the persisted ciphertext directly to the freshly
                // sealed block. Restore/export still run full authentication.
                ensure!(fs::read(path).await? == sealed, "backup write verification");
                self.added += bytes.len() as u64;
            }
        }
        Ok(hash)
    }
    pub async fn read(&self, s: &AppState, hash: &str) -> Result<Vec<u8>> {
        ensure!(self.blocks.contains(hash));
        let data = fs::read(root(s).join(self.block(hash))).await?;
        ensure!(data.len() <= MAX_BLOCK);
        let key = s.config.require_master_key()?.clone();
        let (plain, actual) = tokio::task::spawn_blocking(move || -> Result<_> {
            let plain = key.decrypt(std::str::from_utf8(&data)?)?;
            let actual = digest(&plain);
            Ok((plain, actual))
        })
        .await??;
        ensure!(plain.len() <= CHUNK && actual == hash);
        Ok(plain)
    }
    pub async fn check(&self, s: &AppState) -> Result<()> {
        for key in &self.blocks {
            self.read(s, key).await?;
        }
        Ok(())
    }
    pub async fn install(&self, s: &AppState, key: &str, data: &[u8]) -> Result<()> {
        let plain = open(s, data)?;
        ensure!(plain.len() <= CHUNK && digest(&plain) == key);
        if self.read(s, key).await.is_err() {
            atomic(root(s).join(self.block(key)), data).await?;
        }
        Ok(())
    }
    pub async fn export(&self, s: &AppState) -> Result<fs::File> {
        let mut f = fs::File::from_std(tempfile::tempfile_in(root(s))?);
        if self.records() {
            for hash in self.tables.values().flatten() {
                f.write_all(&self.read(s, hash).await?).await?;
            }
        } else {
            f.write_all(MAGIC).await?;
            let manifest = self.encode(s)?;
            f.write_u64(manifest.len() as u64).await?;
            f.write_all(&manifest).await?;
            for key in &self.blocks {
                let data = fs::read(root(s).join(self.block(key))).await?;
                ensure!(digest(&open(s, &data)?) == *key);
                f.write_u64(data.len() as u64).await?;
                f.write_all(&data).await?;
            }
        }
        f.rewind().await?;
        Ok(f)
    }
}
async fn frame(src: &mut (impl AsyncRead + Unpin), limit: usize) -> Result<Vec<u8>> {
    let n = src.read_u64().await?;
    ensure!(n > 0 && n <= limit as u64);
    let mut data = vec![0; n as usize];
    src.read_exact(&mut data).await?;
    Ok(data)
}
pub async fn import(s: &AppState, mut f: fs::File) -> Result<Manifest> {
    let mut magic = vec![0; MAGIC.len()];
    f.read_exact(&mut magic).await?;
    ensure!(magic == MAGIC);
    let m = Manifest::decode(s, &frame(&mut f, MAX_MANIFEST).await?)?;
    for key in &m.blocks {
        m.install(s, key, &frame(&mut f, MAX_BLOCK).await?).await?;
    }
    ensure!(f.read(&mut [0]).await? == 0);
    m.publish(s).await?;
    Ok(m)
}
pub async fn catalog(s: &AppState) -> Result<(Vec<Manifest>, usize)> {
    let mut unreadable = 0;
    fs::create_dir_all(root(s)).await?;
    let mut dir = fs::read_dir(root(s)).await?;
    let mut out = vec![];
    while let Some(entry) = dir.next_entry().await? {
        if let Some(id) = entry
            .file_name()
            .to_str()
            .and_then(|n| n.strip_suffix(".pxm"))
        {
            match Manifest::load(s, id).await {
                Ok(m) => out.push(m),
                Err(_) => unreadable += 1,
            }
        }
    }
    out.sort_by_key(|v| std::cmp::Reverse(v.time));
    Ok((out, unreadable))
}
pub async fn list(s: &AppState) -> Result<Vec<Manifest>> {
    let (items, unreadable) = catalog(s).await?;
    ensure!(unreadable == 0, "unreadable manifest; retention suspended");
    Ok(items)
}
/// Only collect unreferenced blocks after validating every retained manifest.
pub async fn prune(s: &AppState, job: &str, keep: usize) -> Result<()> {
    let mut live = BTreeSet::new();
    let mut count = 0;
    for m in list(s).await? {
        if m.job == job {
            count += 1;
            if count > keep {
                fs::remove_file(root(s).join(m.name())).await?;
                continue;
            }
        }
        live.extend(m.blocks.iter().map(|h| m.block(h)));
    }
    let mut dir = fs::read_dir(root(s)).await?;
    while let Some(e) = dir.next_entry().await? {
        let name = e.file_name().to_string_lossy().into_owned();
        if (name.ends_with(".blk") && !live.contains(&name))
            || (name.ends_with(".part")
                && e.metadata()
                    .await?
                    .modified()?
                    .elapsed()
                    .unwrap_or_default()
                    .as_secs()
                    > 86400)
        {
            fs::remove_file(e.path()).await?;
        }
    }
    Ok(())
}

/// Only remove blocks belonging to the selected version. No scan of unrelated
/// files and no target-side deletion, even when a mirror was configured.
pub async fn delete_local(s: &AppState, id: &str) -> Result<u64> {
    ensure!(valid_hex(id, 32) && super::pending(s).await?.is_none());
    let versions = list(s).await?;
    let selected = versions
        .iter()
        .find(|v| v.id == id)
        .context("unknown version")?;
    let mut exclusive: BTreeSet<_> = selected.blocks.iter().map(|h| selected.block(h)).collect();
    for other in &versions {
        if other.id != id && other.job.ends_with("-snapshot") && selected.job.ends_with("-snapshot")
        {
            for h in &other.blocks {
                exclusive.remove(&other.block(h));
            }
        }
    }
    fs::remove_file(root(s).join(selected.name())).await?;
    let mut removed = 0;
    for name in exclusive {
        match fs::remove_file(root(s).join(name)).await {
            Ok(()) => removed += 1,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::warn!(error=%err,"剩余无引用数据块将在后续保留期清理时回收"),
        }
    }
    Ok(removed)
}
