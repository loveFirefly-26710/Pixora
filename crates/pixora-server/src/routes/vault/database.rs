//! Logical export across SQLite, MySQL and PostgreSQL. Only application tables
//! are restored. No archive-provided SQL or destination path is executed.
use super::*;
use archive::{Manifest, CHUNK};
use futures_util::TryStreamExt;
use pixora_repo::{get_str, Dialect};
use serde_json::Map;
use sha2::{Digest, Sha256};
use sqlx::{Column, Row, ValueRef};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TABLES: &[&str] = &[
    "user_groups",
    "users",
    "user_actions",
    "sessions",
    "email_verifications",
    "disposable_domains",
    "email_templates",
    "mail_outbox",
    "albums",
    "blobs",
    "images",
    "tags",
    "image_tags",
    "upload_jobs",
    "api_tokens",
    "rate_limit_policies",
    "rate_counters",
    "ip_rules",
    "terms_versions",
    "terms_consents",
    "settings",
    "storage_backends",
    "audit_logs",
    "storage_objects",
    "recovery_codes",
    "user_identities",
    "announcement_reads",
    "photo_shares",
    "favorite_images",
    "image_traffic",
    "image_reports",
    "share_visits",
    "smart_albums",
    "teams",
    "team_members",
    "team_images",
    "team_events",
    "hook_subscriptions",
    "hook_deliveries",
    "team_invite_cooldown",
];
pub fn tables(job: &str) -> &'static [&'static str] {
    match job {
        "logs" => &["audit_logs"],
        "sessions" => &["sessions"],
        "team-events" => &["team_events"],
        "traffic" => &["image_traffic"],
        "actions" => &["user_actions"],
        _ => TABLES,
    }
}
type Record = Map<String, Value>;

async fn file_blocks(s: &AppState, m: &mut Manifest, row: &Record, copy: bool) -> Result<Value> {
    let mut src = s
        .storage
        .open_object(
            row["storage_driver"].as_str().context("driver")?,
            row["backend_id"].as_i64(),
            row["storage_key"].as_str().context("key")?,
        )
        .await?;
    let mut sum = Sha256::new();
    let mut count = 0;
    let mut parts = Vec::new();
    let mut buf = Vec::with_capacity(CHUNK);
    loop {
        buf.clear();
        let size = (&mut src).take(CHUNK as u64).read_to_end(&mut buf).await?;
        if size == 0 {
            break;
        }
        count += size;
        // For one-block images the block digest already is the image digest.
        if !copy || row["size"].as_u64().unwrap_or_default() > CHUNK as u64 {
            sum.update(&buf);
        }
        if copy {
            parts.push(m.add(s, &buf).await?);
        }
    }
    ensure!(
        row["size"] == count
            && row["sha256"]
                == if copy && parts.len() == 1 {
                    parts[0].clone()
                } else {
                    hex::encode(sum.finalize())
                },
        "blob checksum"
    );
    Ok(json!(parts))
}
async fn flush(s: &AppState, m: &mut Manifest, table: &str, data: &mut Vec<u8>) -> Result<()> {
    for part in data.chunks(CHUNK) {
        let key = m.add(s, part).await?;
        m.tables.get_mut(table).unwrap().push(key);
    }
    data.clear();
    Ok(())
}
pub async fn capture(s: &AppState, job: &str) -> Result<Manifest> {
    ensure!(JOBS.contains(&job));
    fs::create_dir_all(archive::root(s)).await?;
    let db = s.repo.db();
    if job == "traffic" || tables(job) == TABLES {
        s.traffic.persist(db).await?;
    }
    let mut m = Manifest::new(s, job)?;
    let previous = if job == "site-snapshot" {
        archive::catalog(s)
            .await?
            .0
            .into_iter()
            .find(|v| v.job == job && !v.media.is_empty())
    } else {
        None
    };
    let mut tx = db.pool().begin().await?;
    if db.dialect() == Dialect::Postgres {
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *tx)
            .await?;
    }
    for &table in tables(job) {
        m.tables.insert(table.into(), vec![]);
        let cols = match (job, table) {
            ("sessions", _) => "id,user_id,created_at,last_seen_at,revoked_at,device,ip",
            ("logs", _) => "id,actor_id,action,target,ip,created_at",
            ("actions", _) => "id,user_id,actor_id,action,reason,mail_sent,created_at",
            _ => "*",
        };
        let sql = format!("SELECT {cols} FROM {table} ORDER BY 1");
        let mut rows = sqlx::query(&sql).fetch(&mut *tx);
        let mut data = vec![];
        let mut row_number = 0;
        while let Some(row) = rows.try_next().await? {
            let mut item = Record::new();
            for (i, col) in row.columns().iter().enumerate() {
                let name = col.name();
                if matches!(name, "is_global" | "active_flag" | "default_flag") {
                    continue;
                }
                let val = if row.try_get_raw(i)?.is_null() {
                    Value::Null
                } else if table == "storage_objects" && name == "content" {
                    let mut refs = vec![];
                    for bytes in row.try_get::<Vec<u8>, _>(i)?.chunks(CHUNK) {
                        refs.push(m.add(s, bytes).await?);
                    }
                    json!(refs)
                } else if let Ok(v) = row.try_get::<i64, _>(i) {
                    json!(v)
                } else if let Ok(v) = row.try_get::<i32, _>(i) {
                    json!(v)
                } else {
                    json!(get_str(&row, name)?)
                };
                item.insert(name.into(), val);
            }
            if table == "blobs" && m.full() && item["storage_driver"] != "database" {
                let sha = item["sha256"].as_str().context("media digest")?;
                let size = item["size"].as_u64().context("media size")?;
                let reused = match previous.as_ref() {
                    Some(old) => m.reuse(s, old, sha, size).await?,
                    None => false,
                };
                let blocks = if reused {
                    json!(m.media[sha])
                } else {
                    let refs = file_blocks(s, &mut m, &item, true).await?;
                    if job == "site-snapshot" {
                        m.media
                            .insert(sha.to_string(), serde_json::from_value(refs.clone())?);
                    }
                    refs
                };
                item.insert("_blocks".into(), blocks);
            }
            serde_json::to_writer(&mut data, &item)?;
            data.push(b'\n');
            m.rows += 1;
            row_number += 1;
            if row_number % 512 == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(4)).await;
            }
            if data.len() >= CHUNK / 4 || row_number % 256 == 0 {
                flush(s, &mut m, table, &mut data).await?;
            }
        }
        flush(s, &mut m, table, &mut data).await?;
    }
    tx.commit().await?;
    // add/reuse have verified every block before we publish the manifest.
    m.publish(s).await?;
    Ok(m)
}
fn parts(value: &Value) -> Result<Vec<&str>> {
    value
        .as_array()
        .context("blocks")?
        .iter()
        .map(|v| v.as_str().context("block key"))
        .collect()
}
async fn materialize(s: &AppState, m: &Manifest, row: &mut Record) -> Result<()> {
    let sha = row["sha256"].as_str().context("digest")?;
    let ext = row["ext"].as_str().context("extension")?;
    ensure!(
        archive::valid_hex(sha, 64)
            && ext.len() <= 20
            && ext.bytes().all(|c| c.is_ascii_alphanumeric())
    );
    let key = pixora_storage::cas_key(sha, ext);
    let path = s.config.data_dir.join(&key);
    let dir = path.parent().context("directory")?;
    fs::create_dir_all(dir).await?;
    let tmp = tempfile::NamedTempFile::new_in(dir)?;
    let mut f = fs::File::from_std(tmp.reopen()?);
    let mut sum = Sha256::new();
    let mut count = 0;
    for hash in parts(&row["_blocks"])? {
        let buf = m.read(s, hash).await?;
        sum.update(&buf);
        count += buf.len();
        f.write_all(&buf).await?;
    }
    ensure!(
        sha == hex::encode(sum.finalize()) && row["size"] == count,
        "image checksum"
    );
    f.sync_all().await?;
    drop(f);
    tmp.persist(path)?;
    row.remove("_blocks");
    row.insert("storage_key".into(), json!(key));
    row.insert("storage_driver".into(), json!("local"));
    row.insert("backend_id".into(), Value::Null);
    Ok(())
}
async fn insert(
    s: &AppState,
    m: &Manifest,
    tx: &mut sqlx::Transaction<'_, sqlx::Any>,
    table: &str,
    mut row: Record,
) -> Result<()> {
    let db = s.repo.db();
    if table == "blobs" && row["storage_driver"] != "database" {
        if m.full() {
            materialize(s, m, &mut row).await?;
        } else {
            file_blocks(s, &mut Manifest::new(s, "db-backup")?, &row, false).await?;
        }
    }
    let quote = if db.dialect() == Dialect::MySql {
        char::from(96)
    } else {
        '"'
    };
    let mut columns = vec![];
    let mut params = vec![];
    for (k, v) in &row {
        ensure!(k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        columns.push(format!("{quote}{k}{quote}"));
        params.push(if v.is_null() { "NULL" } else { "?" });
    }
    let sql = db.sql(&format!(
        "INSERT INTO {table} ({}) VALUES ({})",
        columns.join(","),
        params.join(",")
    ));
    let mut q = sqlx::query(&sql);
    for (key, val) in &row {
        q = match val {
            Value::Null => continue,
            Value::Number(n) => q.bind(n.as_i64().context("number")?),
            Value::String(v) => q.bind(v.clone()),
            Value::Array(_) if table == "storage_objects" && key == "content" => {
                let mut bytes = vec![];
                for hash in parts(val)? {
                    bytes.extend(m.read(s, hash).await?);
                }
                ensure!(row["size"] == bytes.len());
                q.bind(bytes)
            }
            _ => anyhow::bail!("invalid field"),
        };
    }
    q.execute(&mut **tx)
        .await
        .with_context(|| format!("restore {table}"))?;
    Ok(())
}
pub async fn restore(s: &AppState, m: &Manifest) -> Result<()> {
    let db = s.repo.db();
    ensure!(!m.records() && m.dialect == db.dialect().as_str());
    m.check(s).await?;
    let mut tx = db.pool().begin().await?;
    for table in TABLES.iter().rev() {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(&mut *tx)
            .await?;
    }
    let mut parents = vec![];
    let mut count = 0;
    for &table in TABLES {
        let mut line = vec![];
        for hash in &m.tables[table] {
            let bytes = m.read(s, hash).await?;
            for seg in bytes.split_inclusive(|b| *b == b'\n') {
                line.extend_from_slice(seg);
                if !line.ends_with(b"\n") {
                    continue;
                }
                let mut item: Record = serde_json::from_slice(&line)?;
                line.clear();
                count += 1;
                // Never resurrect login cookies or pending one-time codes.
                if matches!(table, "email_verifications" | "share_visits")
                    || (table == "photo_shares"
                        && item.get("stopped").and_then(Value::as_i64) == Some(1))
                {
                    continue;
                }
                if table == "sessions" && item["revoked_at"].is_null() {
                    item.insert("revoked_at".into(), json!(Utc::now().to_rfc3339()));
                }
                if table == "albums" {
                    if let Some(parent) = item["parent_id"].as_i64() {
                        parents.push((parent, item["id"].as_i64().context("album id")?));
                        item.insert("parent_id".into(), Value::Null);
                    }
                }
                insert(s, m, &mut tx, table, item).await?;
            }
        }
        ensure!(line.is_empty());
    }
    ensure!(count == m.rows);
    for (parent, id) in parents {
        sqlx::query(&db.sql("UPDATE albums SET parent_id=? WHERE id=?"))
            .bind(parent)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    if db.dialect() == Dialect::Postgres {
        for &t in TABLES {
            let seq:Option<String>=sqlx::query_scalar("SELECT pg_get_serial_sequence(table_name,'id') FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND column_name='id'").bind(t).fetch_optional(&mut *tx).await?.flatten();
            if let Some(name) = seq {
                sqlx::query(&format!(
                    "SELECT setval($1::regclass,GREATEST(COALESCE(MAX(id),0),1)) FROM {t}"
                ))
                .bind(name)
                .execute(&mut *tx)
                .await?;
            }
        }
    }
    tx.commit().await?;
    Ok(())
}
