//! Application-level image payloads. No IP, URL, filename or account identifiers.
use crate::Result;
use chrono::Utc;
use pixora_repo::{
    model::{get_i64, get_str},
    Args, Db, Dialect,
};
use serde::Serialize;
use std::sync::{Arc, Mutex};

#[derive(Clone, Copy)]
pub enum Kind {
    Original,
    Thumbnail,
    Share,
}

#[derive(Clone, Copy, Default, Serialize, PartialEq)]
pub struct Bucket {
    pub hour: i64,
    pub requests: u64,
    pub original: u64,
    pub thumbnail: u64,
    pub share: u64,
    pub delegated: u64,
}

#[derive(Default)]
pub struct Traffic {
    instance: String,
    saved: tokio::sync::Mutex<[Bucket; 24]>,
    slots: Mutex<[Bucket; 24]>,
}

fn hour() -> i64 {
    Utc::now().timestamp().div_euclid(3600) * 3600
}

impl Traffic {
    pub fn new() -> Result<Self> {
        Ok(Self {
            instance: pixora_crypto::token::random_hex(16)?,
            ..Default::default()
        })
    }

    // Per-process totals make retrying a write safe even after a lost acknowledgement.
    pub async fn persist(&self, db: &Db) -> Result<()> {
        let mut saved = self.saved.lock().await;
        let pending = *self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let update=match db.dialect() {
            Dialect::MySql => "ON DUPLICATE KEY UPDATE requests=VALUES(requests), original_bytes=VALUES(original_bytes), thumbnail_bytes=VALUES(thumbnail_bytes), share_bytes=VALUES(share_bytes), delegated=VALUES(delegated)",
            _ => "ON CONFLICT(bucket_start,instance_id) DO UPDATE SET requests=excluded.requests, original_bytes=excluded.original_bytes, thumbnail_bytes=excluded.thumbnail_bytes, share_bytes=excluded.share_bytes, delegated=excluded.delegated",
        };
        let sql=format!("INSERT INTO image_traffic (bucket_start,instance_id,requests,original_bytes,thumbnail_bytes,share_bytes,delegated) VALUES(?,?,?,?,?,?,?) {update}");
        for (i, b) in pending.into_iter().enumerate() {
            if b == saved[i] || b.hour == 0 {
                continue;
            }
            db.execute(
                &sql,
                Args::new()
                    .int(b.hour)
                    .text(&self.instance)
                    .int(b.requests as i64)
                    .int(b.original as i64)
                    .int(b.thumbnail as i64)
                    .int(b.share as i64)
                    .int(b.delegated as i64),
            )
            .await?;
            saved[i] = b;
        }
        Ok(())
    }

    pub async fn history(&self, db: &Db, hours: i64) -> Result<Vec<Bucket>> {
        if !matches!(hours, 24 | 168 | 720 | 4320 | 8760) {
            return Err(crate::AppError::bad_request(
                "流量范围支持 24、168、720、4320 或 8760 小时",
            ));
        }
        let now = hour();
        let first = now - (hours - 1) * 3600;
        let rows=db.fetch_all("SELECT bucket_start,instance_id,requests,original_bytes,thumbnail_bytes,share_bytes,delegated FROM image_traffic WHERE bucket_start BETWEEN ? AND ?",Args::new().int(first).int(now)).await?;
        let mut buckets: Vec<_> = (0..hours)
            .map(|n| Bucket {
                hour: first + n * 3600,
                ..Bucket::default()
            })
            .collect();
        let local = self.window(now);
        for &b in &local {
            buckets[((b.hour - first) / 3600) as usize] = b;
        }
        for row in rows {
            let at = get_i64(&row, "bucket_start")?;
            if at >= local[0].hour && get_str(&row, "instance_id")? == self.instance {
                continue;
            }
            let b = &mut buckets[((at - first) / 3600) as usize];
            b.requests += get_i64(&row, "requests")? as u64;
            b.original += get_i64(&row, "original_bytes")? as u64;
            b.thumbnail += get_i64(&row, "thumbnail_bytes")? as u64;
            b.share += get_i64(&row, "share_bytes")? as u64;
            b.delegated += get_i64(&row, "delegated")? as u64;
        }
        Ok(buckets)
    }

    pub async fn prune(&self, db: &Db) -> Result<()> {
        db.execute(
            "DELETE FROM image_traffic WHERE bucket_start<?",
            Args::new().int(hour() - 8759 * 3600),
        )
        .await?;
        Ok(())
    }

    fn record(&self, at: i64, kind: Option<Kind>, bytes: u64) {
        let mut slots = self.slots.lock().unwrap_or_else(|err| err.into_inner());
        let slot = &mut slots[at.div_euclid(3600).rem_euclid(24) as usize];
        if slot.hour > at {
            return;
        }
        if slot.hour != at {
            *slot = Bucket {
                hour: at,
                ..Default::default()
            };
        }
        match kind {
            Some(Kind::Original) => slot.original += bytes,
            Some(Kind::Thumbnail) => slot.thumbnail += bytes,
            Some(Kind::Share) => slot.share += bytes,
            None => {
                slot.delegated += 1;
                return;
            }
        }
        slot.requests += 1;
    }

    pub fn delegated(&self) {
        self.record(hour(), None, 0);
    }

    pub fn transfer(self: &Arc<Self>, kind: Kind) -> Transfer {
        Transfer {
            traffic: self.clone(),
            kind,
            bytes: 0,
        }
    }

    pub fn snapshot(&self) -> Vec<Bucket> {
        self.window(hour())
    }

    fn window(&self, now: i64) -> Vec<Bucket> {
        let slots = self.slots.lock().unwrap_or_else(|err| err.into_inner());
        (0..24)
            .rev()
            .map(|offset| {
                let at = now - offset * 3600;
                let slot = slots[at.div_euclid(3600).rem_euclid(24) as usize];
                if slot.hour == at {
                    slot
                } else {
                    Bucket {
                        hour: at,
                        ..Default::default()
                    }
                }
            })
            .collect()
    }
}

// Accumulate without locking while streaming. Attribute the bytes when the response ends.
pub struct Transfer {
    traffic: Arc<Traffic>,
    kind: Kind,
    bytes: u64,
}
impl Transfer {
    pub fn add(&mut self, size: usize) {
        self.bytes += size as u64;
    }
}
impl Drop for Transfer {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.traffic.record(hour(), Some(self.kind), self.bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn history_survives_restart_and_does_not_double_count() {
        let dir = tempfile::tempdir().unwrap();
        let first = crate::tests_support::test_state(&dir).await;
        let at = hour();
        first.traffic.record(at, Some(Kind::Original), 175);
        first.traffic.persist(first.repo.db()).await.unwrap();
        first.traffic.record(at, Some(Kind::Original), 25);
        first.traffic.persist(first.repo.db()).await.unwrap();
        first.traffic.persist(first.repo.db()).await.unwrap();
        let history = first.traffic.history(first.repo.db(), 24).await.unwrap();
        assert_eq!(history.iter().map(|r| r.original).sum::<u64>(), 200);
        first.shutdown().await;
        let next = crate::tests_support::test_state(&dir).await;
        let db = next.repo.db();
        next.traffic.record(at, Some(Kind::Share), 12);
        next.traffic.persist(db).await.unwrap();
        let history = next.traffic.history(db, 720).await.unwrap();
        assert_eq!(history.len(), 720);
        assert_eq!(
            history.iter().map(|r| r.original + r.share).sum::<u64>(),
            212
        );
        assert_eq!(history.iter().map(|r| r.requests).sum::<u64>(), 3);
        assert!(next.traffic.history(db, 721).await.is_err());
    }

    #[test]
    fn traffic_rolls_over_without_mixing_hours() {
        let stats = Traffic::default();
        let start = 86400;
        stats.record(start, Some(Kind::Original), 100);
        stats.record(start, Some(Kind::Thumbnail), 5);
        stats.record(start, None, 0);
        let frame = stats.window(start);
        assert_eq!(frame.len(), 24);
        assert_eq!(
            (
                frame[23].requests,
                frame[23].delegated,
                frame[23].original,
                frame[23].thumbnail
            ),
            (2, 1, 100, 5)
        );
        stats.record(start + 86400, Some(Kind::Share), 50);
        let next = stats.window(start + 86400);
        assert_eq!(
            (next[23].requests, next[23].original, next[23].share),
            (1, 0, 50)
        );
    }
}
