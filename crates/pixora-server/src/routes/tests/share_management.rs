use super::*;
use pixora_repo::Args;
use serde_json::json;

#[tokio::test]
async fn share_paging_reminders_and_batch_permissions() {
    let (s, _dir) = test_state().await;
    let user = add_user(&s, "shares@example.com", "8753", false).await;
    let other = add_user(&s, "other@example.com", "8754", false).await;
    let cookie = login_cookie(&s, &user).await;
    let other_cookie = login_cookie(&s, &other).await;
    v2_token(&s, &user, "paging", &["v2:upload"]).await;
    let router = app(s.clone());
    let response = router
        .clone()
        .oneshot(multipart_upload(
            "/api/v2/me/images",
            "paging",
            PNG_1X1,
            "pin.png",
        ))
        .await
        .unwrap();
    let id = body_json(response).await["data"]["id"].as_i64().unwrap();
    let db = s.repo.db();
    let now = chrono::Utc::now().timestamp();
    db.execute("WITH RECURSIVE numbers(x) AS (VALUES (1) UNION ALL SELECT x+1 FROM numbers WHERE x<1000)
        INSERT INTO photo_shares(code,owner_id,title,image_ids,access_hash,expires_at,project,remind_minutes)
        SELECT printf('%064x',x),?,printf('共享-%04d',x),?,'dummy',?,CASE WHEN x%2=0 THEN 'A' ELSE '' END,
        CASE WHEN x<=3 THEN 60 ELSE 0 END FROM numbers",
        Args::new().int(user.id).text(format!("[{id}]")).int(now+3400)).await.unwrap();
    let read_list = async |path: &str| {
        let response = router
            .clone()
            .oneshot(get(path, Some(&cookie)))
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        body_json(response).await["data"].clone()
    };
    let start = std::time::Instant::now();
    let page = read_list("/api/v1/shares?page=1&size=20").await;
    let paged = start.elapsed();
    let start = std::time::Instant::now();
    let all = read_list("/api/v1/shares").await;
    println!(
        "1000 shares SQLite, 20 rows {:?} {} bytes, all {:?} {} bytes",
        paged,
        page.to_string().len(),
        start.elapsed(),
        all.to_string().len()
    );
    assert_eq!(page["total"], 1000);
    assert_eq!(page["items"].as_array().unwrap().len(), 20);
    assert!(page["items"][0]["preview"].is_string());
    assert!(page.to_string().len() * 30 < all.to_string().len());
    assert_eq!(
        read_list("/api/v1/shares?page=9999&size=50&project=A").await["page"],
        10
    );
    assert_eq!(
        read_list("/api/v1/shares?page=1&ungrouped=true").await["total"],
        500
    );
    assert_eq!(read_list("/api/v1/shares?page=1&q=%25").await["total"], 0);
    assert_eq!(read_list("/api/v1/shares?page=1&q=0027").await["total"], 1);
    assert_eq!(
        read_list("/api/v1/shares?page=1&status=due").await["total"],
        3
    );
    let alerts = "/api/v1/shares/reminders";
    assert_eq!(read_list(alerts).await, json!({"count":3}));
    let outside = router
        .clone()
        .oneshot(get(alerts, Some(&other_cookie)))
        .await
        .unwrap();
    assert_eq!(body_json(outside).await["data"], json!({"count":0}));
    let c = |x: i32| format!("{x:064x}");
    let target = format!("/api/v1/shares/{}/settings", c(1));
    let post = async |path: &str, body: serde_json::Value| {
        router
            .clone()
            .oneshot(post_json(path, Some(&cookie), Some("csrf-8753"), body))
            .await
            .unwrap()
    };
    let change = json!({"expires_at":now+86400,"previous_expiry":now+3400,"remind_minutes":60,"project":"B"});
    assert_eq!(post(&target, change.clone()).await.status(), 200);
    assert_eq!(post(&target, change).await.status(), 409);
    assert_eq!(read_list(alerts).await["count"], 2);
    db.execute(
        "UPDATE images SET taken_down=1 WHERE id=?",
        Args::new().int(id),
    )
    .await
    .unwrap();
    assert_eq!(read_list(alerts).await["count"], 0);
    assert_eq!(
        read_list("/api/v1/shares?page=1&status=unavailable").await["total"],
        0
    );
    db.execute(
        "UPDATE images SET taken_down=0 WHERE id=?",
        Args::new().int(id),
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO share_visits(ticket,share_code,expires_at) VALUES('test',?,?)",
        Args::new().text(c(2)).int(now + 60),
    )
    .await
    .unwrap();
    let batch = "/api/v1/shares/batch";
    let payload = json!({"action":"stop","codes":[c(2),c(3),c(1001)]});
    let denied = router
        .clone()
        .oneshot(post_json(
            batch,
            Some(&other_cookie),
            Some("csrf-8754"),
            payload.clone(),
        ))
        .await
        .unwrap();
    assert_eq!(body_json(denied).await["data"]["updated"], json!([]));
    assert_eq!(
        post(batch, json!({"action":"stop","codes":[c(1),c(1)]}))
            .await
            .status(),
        400
    );
    assert_eq!(
        post(
            batch,
            json!({"action":"group","project":"B","codes":[c(2),c(3)]})
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        read_list("/api/v1/shares?page=1&project=B").await["total"],
        3
    );
    let result = body_json(post(batch, payload).await).await;
    assert_eq!(result["data"]["updated"], json!([c(2), c(3)]));
    assert_eq!(result["data"]["failed"].as_array().unwrap().len(), 1);
    assert_eq!(read_list(alerts).await["count"], 0);
    assert!(!db
        .exists(
            "SELECT 1 FROM share_visits WHERE ticket='test'",
            Args::new()
        )
        .await
        .unwrap());
    assert_eq!(
        db.count("SELECT COUNT(*) AS total FROM photo_shares WHERE code IN (?,?)",Args::new().text(c(2)).text(c(3))).await.unwrap(),0
    );
    assert_eq!(
        read_list("/api/v1/shares?page=1&status=stopped").await["total"],
        0
    );
}

#[tokio::test]
async fn site_asset_preview_requires_admin_and_rechecks_age_version_and_references() {
    use pixora_core::settings::keys;
    let (s, _dir) = test_state().await;
    let user = add_user(&s, "admin@example.com", "8790", true).await;
    let cookie = login_cookie(&s, &user).await;
    let ordinary = add_user(&s, "person@example.com", "8791", false).await;
    let other = login_cookie(&s, &ordinary).await;
    let path = "/api/v1/admin/settings/unused-assets";
    let router = app(s.clone());
    assert_eq!(
        router
            .clone()
            .oneshot(get(path, Some(&other)))
            .await
            .unwrap()
            .status(),
        403
    );
    let id = |i: i32| format!("1712345678912345678-{i}");
    let key = |i: i32| format!("{}{}", keys::BACKGROUND_ASSET_PREFIX, id(i));
    let entry = |i: i32| format!("asset:{}", id(i));
    for i in 0..6 {
        s.repo.put_asset(&key(i), PNG_1X1).await.unwrap();
    }
    s.settings
        .save_site_assets(keys::APPEARANCE_BACKGROUNDS, &[entry(0), entry(1)])
        .await
        .unwrap();
    s.repo
        .db()
        .execute(
            "UPDATE storage_objects SET updated_at='2000-01-01T00:00:00.000000Z'",
            Args::new(),
        )
        .await
        .unwrap();
    s.settings
        .save_site_assets(keys::APPEARANCE_BACKGROUNDS, &[entry(0)])
        .await
        .unwrap();
    let preview = router
        .clone()
        .oneshot(get(path, Some(&cookie)))
        .await
        .unwrap();
    let items = body_json(preview).await["data"]["items"].clone();
    assert_eq!(items.as_array().unwrap().len(), 4);
    s.settings
        .save_site_assets(keys::SITE_DEFAULT_AVATARS, &[entry(2)])
        .await
        .unwrap();
    s.repo.put_asset(&key(3), PNG_1X1).await.unwrap();
    s.repo
        .db()
        .execute(
            "UPDATE users SET avatar=? WHERE id=?",
            Args::new()
                .text(format!("/api/v1/site/background/{}", id(4)))
                .int(ordinary.id),
        )
        .await
        .unwrap();
    let clear = || post_json(path, Some(&cookie), Some("csrf-8790"), items.clone());
    let result = body_json(router.clone().oneshot(clear()).await.unwrap()).await;
    assert_eq!(result["data"], json!({"removed":1,"skipped":3}));
    for i in 0..5 {
        assert!(s.repo.asset_version(&key(i)).await.unwrap().is_some());
    }
    assert!(s.repo.asset_version(&key(5)).await.unwrap().is_none());
    assert!(s
        .settings
        .save_site_assets(keys::APPEARANCE_BACKGROUNDS, &[entry(5)])
        .await
        .is_err());
    let now = chrono::Utc::now().timestamp();
    let logs = |range: &str| {
        get(
            &format!("/api/v1/admin/logs?action=settings_change&query=admin%40example.com&{range}"),
            Some(&cookie),
        )
    };
    let result = router
        .clone()
        .oneshot(logs(&format!("since={}&until={}", now - 60, now + 60)))
        .await
        .unwrap();
    assert_eq!(result.status(), 200);
    let logged = body_json(result).await;
    assert_eq!(logged["data"][0]["target"], "assets.cleanup", "{logged}");
    let old = router
        .clone()
        .oneshot(logs("until=1000000000"))
        .await
        .unwrap();
    assert_eq!(body_json(old).await["data"], json!([]));
    assert_eq!(
        router
            .clone()
            .oneshot(logs("since=200&until=100"))
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        body_json(router.oneshot(clear()).await.unwrap()).await["data"]["removed"],
        0
    );
}
