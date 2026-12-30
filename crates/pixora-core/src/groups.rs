use crate::{AppError, AppState, Result};
use pixora_repo::{get_bool, get_i64, get_str, Args, RepoError};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub name: String,
    pub quota_cap: i64,
    pub allow_upload: bool,
    pub allow_share: bool,
    pub allow_token: bool,
}

#[derive(Serialize)]
pub struct Group {
    pub id: i64,
    #[serde(flatten)]
    pub policy: Policy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<i64>,
}

fn write_error(err: RepoError) -> AppError {
    if err.is_unique_violation() {
        AppError::Conflict("用户组名称已存在".into())
    } else {
        err.into()
    }
}

impl AppState {
    pub async fn groups(&self, user: Option<i64>) -> Result<Vec<Group>> {
        let (sql, args) = match user {
            Some(id) => (
                "SELECT g.* FROM user_groups g JOIN users u ON u.group_id=g.id WHERE u.id=? AND u.role='user'",
                Args::new().int(id),
            ),
            None => (
                "SELECT g.*, (SELECT COUNT(*) FROM users u WHERE u.group_id=g.id) AS members FROM user_groups g ORDER BY g.id",
                Args::new(),
            ),
        };
        let rows = self.repo.db().fetch_all(sql, args).await?;
        rows.iter()
            .map(|row| {
                Ok(Group {
                    id: get_i64(row, "id")?,
                    policy: Policy {
                        name: get_str(row, "name")?,
                        quota_cap: get_i64(row, "quota_cap")?,
                        allow_upload: get_bool(row, "allow_upload")?,
                        allow_share: get_bool(row, "allow_share")?,
                        allow_token: get_bool(row, "allow_token")?,
                    },
                    members: if user.is_some() {
                        None
                    } else {
                        Some(get_i64(row, "members")?)
                    },
                })
            })
            .collect()
    }

    pub async fn group_for(&self, id: i64) -> Result<Option<Group>> {
        Ok(self.groups(Some(id)).await?.pop())
    }

    pub async fn check_token_access(&self, id: i64) -> Result<()> {
        if self
            .group_for(id)
            .await?
            .is_some_and(|g| !g.policy.allow_token)
        {
            return Err(AppError::forbidden("所在用户组未开放 API 令牌"));
        }
        Ok(())
    }

    pub async fn save_group(&self, admin: i64, id: Option<i64>, mut p: Policy) -> Result<i64> {
        p.name = p.name.trim().to_owned();
        if !(1..=48).contains(&p.name.chars().count()) || p.name.chars().any(char::is_control) {
            return Err(AppError::bad_request("组名须为 1–48 个可见字符"));
        }
        if !(0..=9_007_199_254_740_991).contains(&p.quota_cap) {
            return Err(AppError::bad_request("组配额上限超出范围"));
        }
        let args = Args::new()
            .text(&p.name)
            .int(p.quota_cap)
            .int(p.allow_upload as i64)
            .int(p.allow_share as i64)
            .int(p.allow_token as i64);
        let db = self.repo.db();
        let key = if let Some(key) = id {
            if !db
                .exists("SELECT 1 FROM user_groups WHERE id=?", Args::new().int(key))
                .await?
            {
                return Err(AppError::not_found("用户组"));
            }
            db.execute("UPDATE user_groups SET name=?,quota_cap=?,allow_upload=?,allow_share=?,allow_token=? WHERE id=?",
                args.int(key)).await.map_err(write_error)?;
            key
        } else {
            db.insert_returning_id("INSERT INTO user_groups(name,quota_cap,allow_upload,allow_share,allow_token) VALUES(?,?,?,?,?)",
                args).await.map_err(write_error)?
        };
        self.audit_detail(
            if id.is_some() {
                "group.update"
            } else {
                "group.create"
            },
            Some(admin),
            key.to_string(),
            serde_json::json!(p),
            None,
        )
        .await;
        Ok(key)
    }

    pub async fn delete_group(&self, admin: i64, id: i64) -> Result<()> {
        let db = self.repo.db();
        let changed = db.execute("DELETE FROM user_groups WHERE id=? AND NOT EXISTS (SELECT 1 FROM users WHERE group_id=?)",
            Args::new().int(id).int(id)).await?;
        if changed == 0 {
            return Err(AppError::Conflict(
                "组不存在或仍有成员，请先移出成员".into(),
            ));
        }
        self.audit_detail(
            "group.delete",
            Some(admin),
            id.to_string(),
            serde_json::json!({}),
            None,
        )
        .await;
        Ok(())
    }

    pub async fn assign_group(&self, admin: i64, user: i64, group: Option<i64>) -> Result<()> {
        let account = self
            .repo
            .find_user_summary(user)
            .await?
            .ok_or_else(|| AppError::not_found("用户"))?;
        if account.role != "user" || crate::guest::is_guest_uid(&account.uid) {
            return Err(AppError::forbidden("只能为普通注册用户设置分组"));
        }
        let db = self.repo.db();
        if let Some(id) = group {
            if !db
                .exists("SELECT 1 FROM user_groups WHERE id=?", Args::new().int(id))
                .await?
            {
                return Err(AppError::not_found("用户组"));
            }
        }
        if account.group_id == group {
            return Ok(());
        }
        let changed = db
            .execute(
                "UPDATE users SET group_id=? WHERE id=? AND role='user'",
                Args::new().opt_int(group).int(user),
            )
            .await?;
        if changed == 0 {
            return Err(AppError::Conflict("账号已变更，请刷新".into()));
        }
        self.audit_detail(
            "group.assign",
            Some(admin),
            account.uid,
            serde_json::json!({"from":account.group_id,"to":group}),
            None,
        )
        .await;
        Ok(())
    }
}
