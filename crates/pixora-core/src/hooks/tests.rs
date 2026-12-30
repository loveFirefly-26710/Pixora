use super::*;
use crate::tests_support::{make_user, test_state};
use pixora_repo::NewAlbum;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

const SECRET: &str = "local-test-only-signature-secret-123456";

#[test]
fn targets_require_named_https_and_secret() {
    for url in [
        "http://example.org/events",
        "https://user:pw@example.org",
        "https://example.org/#fragment",
    ] {
        let raw = json!({"demo":{"url":url,"secret":SECRET}}).to_string();
        assert!(Hooks::parse(&raw).is_err());
    }
    assert!(Hooks::parse(r#"{"demo":{"url":"https://example.org","secret":"short"}}"#).is_err());
}

async fn mock(listener: TcpListener) {
    let mut first = None;
    for status in ["503 Retry", "204 No Content"] {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let mut headers = BTreeMap::new();
        loop {
            let mut line = String::new();
            assert!(socket.read_line(&mut line).await.unwrap() > 0);
            if line == "\r\n" {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.to_lowercase(), v.trim().to_string());
            }
        }
        let mut bytes = vec![0; headers["content-length"].parse().unwrap()];
        socket.read_exact(&mut bytes).await.unwrap();
        let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(headers["x-pixora-timestamp"].as_bytes());
        mac.update(b".");
        mac.update(&bytes);
        assert_eq!(
            headers["x-pixora-signature"],
            format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
        );
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["event"], "album.created");
        assert_eq!(payload.as_object().unwrap().len(), 5);
        if let Some(previous) = first {
            assert_eq!(previous, bytes);
        }
        first = Some(bytes);
        socket
            .write_all(
                format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn signed_retries_and_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let s = test_state(&dir).await;
    let user = make_user(&s, "test@example.org", "4002").await;
    let repo = &s.repo;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut hooks = Hooks::parse(
        &json!({"demo":{"url":"https://example.org","secret":SECRET,"events":["album.created"]}})
            .to_string(),
    )
    .unwrap();
    // Only inject loopback in this fixture; deployment parsing always requires HTTPS.
    hooks.targets.get_mut("demo").unwrap().url =
        format!("http://{}", listener.local_addr().unwrap());
    let mock = tokio::spawn(mock(listener));
    assert!(hooks
        .set(repo, "demo", "image.created", true)
        .await
        .is_err());
    hooks
        .set(repo, "demo", "album.created", true)
        .await
        .unwrap();
    let mut data = NewAlbum {
        owner_id: user.id,
        name: "private".into(),
        slug: "private".into(),
        description: None,
        visibility: "private".into(),
        sort_order: 0,
    };
    repo.create_album(&data).await.unwrap();
    assert!(repo.create_album(&data).await.is_err());
    assert!(hooks.deliver_one(repo).await.unwrap());
    let log = s.hooks_status().await.unwrap();
    assert_eq!(log["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(log["deliveries"][0]["outcome"], "HTTP 503");
    assert_eq!(log["deliveries"][0]["phase"], "pending");
    assert!(!log.to_string().contains(SECRET));
    hooks
        .set(repo, "demo", "album.created", true)
        .await
        .unwrap();
    assert!(!hooks.deliver_one(repo).await.unwrap());
    repo.db()
        .execute("UPDATE hook_deliveries SET due_at=0", Args::new())
        .await
        .unwrap();
    assert!(hooks.deliver_one(repo).await.unwrap());
    mock.await.unwrap();
    let log = s.hooks_status().await.unwrap();
    assert_eq!(log["deliveries"][0]["phase"], "delivered");
    assert_eq!(log["deliveries"][0]["attempts"], 2);
    data.slug = "second".into();
    repo.create_album(&data).await.unwrap();
    hooks
        .set(repo, "demo", "album.created", false)
        .await
        .unwrap();
    hooks
        .set(repo, "demo", "album.created", true)
        .await
        .unwrap();
    assert!(!hooks.deliver_one(repo).await.unwrap());
    assert_eq!(
        s.hooks_status().await.unwrap()["deliveries"][0]["phase"],
        "cancelled"
    );
}

#[tokio::test]
async fn interrupted_job_can_retry_only_with_its_original_subscription() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = test_state(&dir).await;
    let config = |url: &str| {
        Hooks::parse(&json!({"audit":{"url":url,"secret":SECRET}}).to_string()).unwrap()
    };
    let original = "https://example.invalid/events";
    std::sync::Arc::get_mut(&mut s).unwrap().hooks = config(original);
    let user = make_user(&s, "worker@example.org", "4021").await;
    s.subscribe(user.id, "audit", "album.created", true)
        .await
        .unwrap();
    s.repo
        .create_album(&NewAlbum {
            owner_id: user.id,
            name: "one".into(),
            slug: "one".into(),
            description: None,
            visibility: "private".into(),
            sort_order: 0,
        })
        .await
        .unwrap();
    let log = s.hooks_status().await.unwrap();
    let id = log["deliveries"][0]["id"].as_i64().unwrap();
    assert_eq!(log["targets"]["audit"][0], "album.created");
    assert!(!log.to_string().contains(original));
    assert!(s.retry_hook(user.id, id).await.is_err());
    s.repo
        .db()
        .execute(
            "UPDATE hook_deliveries SET attempts=5,phase='sending',due_at=0",
            Args::new(),
        )
        .await
        .unwrap();
    assert!(s.hooks.deliver_one(&s.repo).await.unwrap());
    assert_eq!(
        s.hooks_status().await.unwrap()["deliveries"][0]["phase"],
        "failed"
    );
    std::sync::Arc::get_mut(&mut s).unwrap().hooks = config("https://example.invalid/changed");
    assert!(s.retry_hook(user.id, id).await.is_err());
    std::sync::Arc::get_mut(&mut s).unwrap().hooks = config(original);
    s.retry_hook(user.id, id).await.unwrap();
    let log = s.hooks_status().await.unwrap();
    assert_eq!(log["deliveries"][0]["attempts"], 0);
    assert_eq!(log["deliveries"][0]["phase"], "pending");
    assert_eq!(log["deliveries"][0]["id"], id);
}
