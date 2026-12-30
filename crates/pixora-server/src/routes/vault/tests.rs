use super::*;
use crate::routes::tests::{add_user, login_cookie, state_with_key, PNG_1X1};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

#[tokio::test]
async fn snapshot_reuse_portable_import_and_recovery() -> Result<()> {
    let (s, _tmp) = state_with_key(Some(pixora_crypto::MasterKey::generate()?)).await;
    let user = add_user(&s, "vault@example.org", "u_1000", true).await;
    login_cookie(&s, &user).await;
    let sha = archive::digest(PNG_1X1);
    let path = pixora_storage::cas_key(&sha, "png");
    let original = s.config.data_dir.join(&path);
    fs::create_dir_all(original.parent().unwrap()).await?;
    fs::write(&original, PNG_1X1).await?;
    sqlx::query("INSERT INTO blobs (sha256, size, mime_type, ext, storage_driver, storage_key, created_at) VALUES (?, ?, 'image/png','png','local',?,?)")
  .bind(&sha).bind(PNG_1X1.len() as i64).bind(path).bind(Utc::now().to_rfc3339()).execute(s.repo.db().pool()).await?;
    sqlx::query("INSERT INTO storage_objects (key,content,size,updated_at) VALUES ('test',?,?,?)")
        .bind(PNG_1X1)
        .bind(PNG_1X1.len() as i64)
        .bind(Utc::now().to_rfc3339())
        .execute(s.repo.db().pool())
        .await?;
    s.settings.set("vault.test", "before").await?;
    let first = database::capture(&s, "site-snapshot").await?;
    let second = database::capture(&s, "site-snapshot").await?;
    assert!(first.added > 0);
    assert_eq!(second.added, 0);
    assert!(archive::delete_local(&s, "../bad").await.is_err());
    archive::atomic(
        root(&s).join("pending"),
        &archive::seal(&s, format!("restore:{}", first.id).as_bytes())?,
    )
    .await?;
    assert!(archive::delete_local(&s, &first.id).await.is_err());
    fs::remove_file(root(&s).join("pending")).await?;
    archive::delete_local(&s, &first.id).await?;
    assert!(Manifest::load(&s, &first.id).await.is_err());
    let backup = database::capture(&s, "site-backup").await?;
    assert!(archive::delete_local(&s, &backup.id).await? > 0);
    assert!(!root(&s).join(backup.name()).exists());
    assert!(archive::delete_local(&s, &backup.id).await.is_err());
    second.check(&s).await?;
    let block_path = root(&s).join(second.block(&sha));
    fs::write(&block_path, b"damage").await?;
    assert!(second.check(&s).await.is_err());
    let repaired = database::capture(&s, "site-snapshot").await?;
    assert!(repaired.added > 0);
    second.check(&s).await?;
    let mut file = second.export(&s).await?;
    let mut raw = Vec::new();
    file.read_to_end(&mut raw).await?;
    assert!(!String::from_utf8_lossy(&raw).contains("vault@example.org"));
    file.rewind().await?;
    fs::remove_file(root(&s).join(second.name())).await?;
    fs::remove_file(root(&s).join(second.block(&sha))).await?;
    let imported = archive::import(&s, file).await?;
    assert_eq!(imported.id, second.id);
    let logs = database::capture(&s, "sessions").await?;
    let mut summary = String::new();
    logs.export(&s).await?.read_to_string(&mut summary).await?;
    assert!(summary.contains("user_id") && !summary.contains("token") && !summary.contains("csrf"));
    s.settings.set("vault.test", "after").await?;
    fs::remove_file(&original).await?;
    database::restore(&s, &imported).await?;
    assert_eq!(fs::read(&original).await?, PNG_1X1);
    let value: String = sqlx::query_scalar("SELECT value FROM settings WHERE name='vault.test'")
        .fetch_one(s.repo.db().pool())
        .await?;
    assert_eq!(value, "before");
    let active: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE revoked_at IS NULL")
        .fetch_one(s.repo.db().pool())
        .await?;
    assert_eq!(active, 0);
    let db = database::capture(&s, "db-backup").await?;
    database::restore(&s, &db).await?;
    let mut bad = db.clone();
    bad.rows += 1;
    assert!(database::restore(&s, &bad).await.is_err());
    assert!(s.repo.find_user_by_id(user.id).await?.is_some());
    let mut broken = raw;
    *broken.last_mut().unwrap() ^= 1;
    let path = root(&s).join("damaged.part");
    fs::write(&path, &broken).await?;
    assert!(archive::import(&s, fs::File::open(path).await?)
        .await
        .is_err());
    for job in JOBS {
        database::capture(&s, job).await?;
    }
    s.repo.db().close().await;
    Ok(())
}

#[tokio::test]
async fn remote_site_roundtrip_and_schedule() -> Result<()> {
    use axum::{
        body::Bytes,
        http::{StatusCode, Uri},
        routing::any,
        Router,
    };
    use pixora_repo::repo::backends::NewBackend;
    use std::collections::BTreeMap;
    let files = Arc::new(tokio::sync::Mutex::new(BTreeMap::<String, Bytes>::new()));
    let store = files.clone();
    let mock = Router::new().fallback(any(move |method: Method, uri: Uri, buf: Bytes| {
        let store = store.clone();
        async move {
            let mut map = store.lock().await;
            let path = uri.path().to_string();
            match method.as_str() {
                "MKCOL" => {
                    map.insert(path, Bytes::new());
                    (StatusCode::CREATED, Bytes::new())
                }
                "PUT" => {
                    map.insert(path, buf);
                    (StatusCode::CREATED, Bytes::new())
                }
                "GET" => map
                    .get(&path)
                    .map(|v| (StatusCode::OK, v.clone()))
                    .unwrap_or((StatusCode::NOT_FOUND, Bytes::new())),
                _ => (StatusCode::BAD_REQUEST, Bytes::new()),
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let (s, _dir) = state_with_key(Some(pixora_crypto::MasterKey::generate()?)).await;
    add_user(&s, "sync@example.org", "u_1000", true).await;
    let mut ids = vec![];
    for (driver, config) in [
        (
            "webdav",
            json!({"base_url":endpoint,"username":"test","password":"offline","prefix":"dav"}),
        ),
        (
            "s3",
            json!({"endpoint":endpoint,"bucket":"bucket","secret_key":"offline","access_key":"test","region":"local","prefix":"s3"}),
        ),
    ] {
        let created = s
            .repo
            .create_backend(&NewBackend {
                label: driver.into(),
                driver: driver.into(),
                enabled: true,
                is_default: false,
                config: s.storage.encrypt_config(&config)?,
                capacity_mode: "auto".into(),
                capacity_total: None,
            })
            .await?;
        ids.push(created.id);
    }
    s.storage.reload().await?;
    let plan =
        json!({"job":"site-snapshot","hour":0,"minute":0,"enabled":true,"keep":3,"targets":ids});
    s.settings
        .set("vault.plan.site-snapshot", &plan.to_string())
        .await?;
    tick(&s).await?;
    tick(&s).await?;
    let list = archive::list(&s).await?;
    assert_eq!(list.len(), 1);
    assert!(files.lock().await.contains_key("/dav/pixora-vault"));
    for id in ids {
        let remote = remote::index(&s, id).await?;
        assert_eq!(remote[0]["id"], list[0].id);
        archive::prune(&s, "site-snapshot", 0).await?;
        let restored = remote::pull(&s, id, &list[0].id).await?;
        restored.check(&s).await?;
        database::restore(&s, &restored).await?;
    }
    s.repo.db().close().await;
    server.abort();
    Ok(())
}

// Exercise the fixed client against a disposable loopback endpoint only.
#[tokio::test]
#[ignore = "requires the optional curl FTP client"]
async fn ftp_put_get_and_missing_index() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let config: transfer::Transfer = serde_json::from_value(json!({
     "protocol":"ftp","host":"127.0.0.1","user":"fixture","password":"local-password",
     "folder":"tests","port":listener.local_addr()?.port()
    }))?;
    let server = tokio::spawn(async move {
        let mut store = std::collections::BTreeMap::<String, Vec<u8>>::new();
        loop {
            let (mut socket, _) = listener.accept().await?;
            let (r, mut w) = socket.split();
            let mut lines = BufReader::new(r).lines();
            w.write_all(b"220 Test\r\n").await?;
            let mut port = None;
            while let Some(line) = lines.next_line().await? {
                let (cmd, arg) = line.split_once(' ').unwrap_or((&line, ""));
                let reply = match cmd {
                    "USER" => "331 Password".into(),
                    "PASS" if arg == "local-password" => "230 Logged in".into(),
                    "PWD" => "257 \"/\"".into(),
                    "CWD" => "250 OK".into(),
                    "TYPE" => "200 OK".into(),
                    "EPSV" => {
                        let data = TcpListener::bind("127.0.0.1:0").await?;
                        let reply = format!(
                            "229 Entering Extended Passive Mode (|||{}|)",
                            data.local_addr()?.port()
                        );
                        port = Some(data);
                        reply
                    }
                    "SIZE" => store
                        .get(arg)
                        .map(|data| format!("213 {}", data.len()))
                        .unwrap_or_else(|| "550 Missing".into()),
                    "RETR" if !store.contains_key(arg) => "550 Missing".into(),
                    "STOR" | "RETR" => {
                        w.write_all(b"150 Go\r\n").await?;
                        let (mut data, _) = port.take().context("passive port")?.accept().await?;
                        if cmd == "STOR" {
                            let mut content = vec![];
                            data.read_to_end(&mut content).await?;
                            store.insert(arg.to_owned(), content);
                        } else {
                            data.write_all(&store[arg]).await?;
                        }
                        data.shutdown().await?;
                        "226 Done".into()
                    }
                    "QUIT" => {
                        w.write_all(b"221 Bye\r\n").await?;
                        break;
                    }
                    _ => "500 Unsupported".into(),
                };
                w.write_all(format!("{reply}\r\n").as_bytes()).await?;
            }
        }
        #[allow(unreachable_code)]
        Ok::<(), anyhow::Error>(())
    });
    let result = config.run("versions.pxi", None, 1024).await.unwrap_err();
    assert!(result.is::<transfer::MissingIndex>(), "{result}");
    let content = b"encrypted sample";
    config.run("test.blk", Some(content.to_vec()), 0).await?;
    assert_eq!(config.run("test.blk", None, 1024).await?, content);
    server.abort();
    Ok(())
}

/// Deterministic mixed-size media for local comparisons, no production data.
#[tokio::test]
#[ignore = "local CPU and elapsed-time comparison"]
async fn capture_workload() -> Result<()> {
    let (s, _dir) = state_with_key(Some(pixora_crypto::MasterKey::generate()?)).await;
    for i in 0..24u8 {
        let mut bytes = vec![
            i;
            if i % 4 == 0 {
                3 * 1024 * 1024
            } else {
                512 * 1024
            }
        ];
        bytes[0] = i + 1;
        let hash = archive::digest(&bytes);
        let key = pixora_storage::cas_key(&hash, "png");
        let path = s.config.data_dir.join(&key);
        fs::create_dir_all(path.parent().unwrap()).await?;
        fs::write(path, &bytes).await?;
        sqlx::query("INSERT INTO blobs (sha256, size, mime_type, ext, storage_driver, storage_key, created_at) VALUES (?, ?, 'image/png','png','local',?,?)")
            .bind(&hash).bind(bytes.len() as i64).bind(key).bind(Utc::now().to_rfc3339()).execute(s.repo.db().pool()).await?;
    }
    for job in [
        "site-backup",
        "site-snapshot",
        "site-snapshot",
        "site-snapshot",
    ] {
        let started = std::time::Instant::now();
        let version = database::capture(&s, job).await?;
        println!(
            "{job} elapsed={:?} bytes={} new={}",
            started.elapsed(),
            version.bytes,
            version.added
        );
    }
    s.repo.db().close().await;
    Ok(())
}
