use crate::{Db, Repo, Result};
use sqlx::{Any, Transaction};

/// Store only the identifier. A rolled-back mutation cannot publish an event.
pub async fn emit(
    db: &Db,
    tx: &mut Transaction<'_, Any>,
    topic: &str,
    resource: impl ToString,
) -> Result<()> {
    let now = chrono::Utc::now().timestamp();
    sqlx::query(&db.sql(
        "INSERT INTO hook_deliveries(destination,topic,generation,resource_id,created_at,due_at)
        SELECT destination,topic,generation,?,?,? FROM hook_subscriptions WHERE topic=?",
    ))
    .bind(resource.to_string())
    .bind(now)
    .bind(now)
    .bind(topic)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

impl Repo {
    pub async fn configure_hook(
        &self,
        dest: &str,
        topic: &str,
        binding: &str,
        generation: Option<&str>,
    ) -> Result<()> {
        let db = self.db();
        let mut tx = db.pool().begin().await?;
        sqlx::query(&db.sql("DELETE FROM hook_subscriptions WHERE destination=? AND topic=?"))
            .bind(dest)
            .bind(topic)
            .execute(&mut *tx)
            .await?;
        sqlx::query(&db.sql("UPDATE hook_deliveries SET phase='cancelled' WHERE destination=? AND topic=? AND phase IN ('pending','sending')"))
            .bind(dest).bind(topic).execute(&mut *tx).await?;
        if let Some(key) = generation {
            sqlx::query(&db.sql("INSERT INTO hook_subscriptions(destination,topic,binding,generation) VALUES(?,?,?,?)"))
                .bind(dest).bind(topic).bind(binding).bind(key).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
