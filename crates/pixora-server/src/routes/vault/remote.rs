use super::*;
use archive::Manifest;
use tokio::io::AsyncReadExt;
use transfer::{MissingIndex, Transfer};

pub async fn options(s: &AppState) -> Result<Value> {
    let mut choices = vec![];
    for b in s.repo.list_backends().await? {
        if b.enabled && matches!(b.driver.as_str(), "s3" | "webdav") {
            choices.push(json!({"id":b.id,"name":format!("{} · {}",b.label,b.driver)}));
        }
    }
    let mut extra = Transfer::load(s).await?;
    if let Some(t) = &mut extra {
        t.password.clear();
        choices.push(json!({"id":-1,"name":format!("{} · {}",t.host,t.protocol)}));
    }
    Ok(json!({"choices":choices,"transfer":extra}))
}
enum Endpoint {
    Backend(Arc<dyn pixora_storage::StorageDriver>),
    Client(Transfer),
}
impl Endpoint {
    async fn load(s: &AppState, id: i64) -> Result<Self> {
        if id == -1 {
            return Ok(Self::Client(Transfer::load(s).await?.context("no client")?));
        }
        let b = s.repo.find_backend(id).await?.context("no backend")?;
        ensure!(b.enabled && matches!(b.driver.as_str(), "s3" | "webdav"));
        let driver = s.storage.resolve(&b.driver, Some(id))?;
        ensure!(
            driver.instance_key() == pixora_storage::registry::instance_key(&b.driver, Some(id))
        );
        Ok(Self::Backend(driver))
    }
    async fn send(&self, name: &str, data: Vec<u8>) -> Result<()> {
        match self {
            Self::Backend(d) => {
                let len = data.len() as u64;
                d.put(
                    &format!("pixora-vault/{name}"),
                    Box::new(std::io::Cursor::new(data)),
                    len,
                    "application/octet-stream",
                )
                .await?;
            }
            Self::Client(c) => {
                c.run(name, Some(data), 0).await?;
            }
        }
        Ok(())
    }
    async fn get(&self, name: &str, max: usize) -> Result<Vec<u8>> {
        match self {
            Self::Backend(d) => {
                let mut v = vec![];
                d.get(&format!("pixora-vault/{name}"))
                    .await?
                    .take((max + 1) as u64)
                    .read_to_end(&mut v)
                    .await?;
                ensure!(v.len() <= max);
                Ok(v)
            }
            Self::Client(c) => c.run(name, None, max).await,
        }
    }
    async fn index(&self, s: &AppState) -> Result<Vec<Value>> {
        let raw = self.get("versions.pxi", archive::MAX_MANIFEST).await?;
        let entries: Vec<Value> = serde_json::from_slice(&archive::open(s, &raw)?)?;
        Ok(entries)
    }
}
pub async fn push(s: &AppState, m: &Manifest, id: i64) -> Result<()> {
    let dest = Endpoint::load(s, id).await?;
    if let Endpoint::Backend(backend) = &dest {
        backend.prepare_collection("pixora-vault").await?;
    }
    // FTP clients create the folder on the first upload. Reject an unreadable
    // index before touching any shared blocks belonging to earlier versions.
    if let Endpoint::Client(_) = &dest {
        dest.send("format.txt", b"Pixora vault 1\n".to_vec())
            .await?;
    }
    // Versions are independently addressable by ID, including those outside the latest index.
    let mut index = match dest.index(s).await {
        Ok(items) => items,
        Err(e)
            if matches!(
                e.downcast_ref::<pixora_storage::StorageError>(),
                Some(pixora_storage::StorageError::NotFound(_))
            ) =>
        {
            vec![]
        }
        Err(e) if matches!(dest, Endpoint::Client(_)) && e.is::<MissingIndex>() => vec![],
        Err(e) => return Err(e),
    };
    for key in &m.blocks {
        let name = m.block(key);
        let valid = |raw: &[u8]| archive::open(s, raw).is_ok_and(|v| archive::digest(&v) == *key);
        if m.job.ends_with("-snapshot")
            && dest
                .get(&name, archive::MAX_BLOCK)
                .await
                .is_ok_and(|raw| valid(&raw))
        {
            continue;
        }
        dest.send(&name, fs::read(archive::root(s).join(&name)).await?)
            .await?;
        ensure!(valid(&dest.get(&name, archive::MAX_BLOCK).await?));
    }
    let manifest = m.encode(s)?;
    dest.send(&m.name(), manifest.clone()).await?;
    ensure!(dest.get(&m.name(), archive::MAX_MANIFEST).await? == manifest);
    index.retain(|entry| entry["id"] != m.id);
    index.insert(0, m.summary());
    index.truncate(1000);
    let raw = archive::seal(s, &serde_json::to_vec(&index)?)?;
    dest.send("versions.pxi", raw.clone()).await?;
    ensure!(dest.get("versions.pxi", archive::MAX_MANIFEST).await? == raw);
    Ok(())
}
pub async fn index(s: &AppState, id: i64) -> Result<Vec<Value>> {
    Endpoint::load(s, id).await?.index(s).await
}
pub async fn pull(s: &AppState, id: i64, key: &str) -> Result<Manifest> {
    ensure!(archive::valid_hex(key, 32));
    let dest = Endpoint::load(s, id).await?;
    let m = Manifest::decode(
        s,
        &dest
            .get(&format!("{key}.pxm"), archive::MAX_MANIFEST)
            .await?,
    )?;
    ensure!(m.id == key);
    for hash in &m.blocks {
        if m.read(s, hash).await.is_ok() {
            continue;
        }
        let bytes = dest.get(&m.block(hash), archive::MAX_BLOCK).await?;
        m.install(s, hash, &bytes).await?;
    }
    m.publish(s).await?;
    Ok(m)
}
