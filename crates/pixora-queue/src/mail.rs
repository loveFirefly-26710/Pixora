//! 发件箱投递。
//!
//! 邮件走「先落库、再投递、失败退避重试」的形状。自建 SMTP 的送达率本来
//! 就是弱项（设计稿把它列进风险清单），再加上网络抖动，一次性投递必然丢信——
//! 而验证码丢了用户就得重新走一遍注册。
//!
//! 首次失败后 2 分钟重试，之后等待 4、8、16、32 分钟，共尝试 6 次。超过后标为永久失败，
//! 界面上能看到失败原因，管理员也就能知道「是不是 SMTP 配置写错了」。

use std::sync::Arc;

use chrono::Utc;

use pixora_core::{AppError, AppState};

use pixora_core::mail::retry_delay_minutes;

/// 投递一批到期邮件，返回成功条数。
pub async fn pump(state: &Arc<AppState>, limit: i64) -> pixora_core::Result<u64> {
    if state.mailer().is_none() {
        // SMTP 没配时不要动发件箱：这些行留着，等管理员配好 SMTP 之后自然会被投递
        return Ok(0);
    }

    let items = state.repo.due_mails(Utc::now(), limit).await?;
    let mut sent = 0u64;

    for item in items {
        match state.deliver_outbox_mail(&item).await {
            Ok(()) => {
                state.repo.mark_mail_sent(item.id, Utc::now()).await?;
                sent += 1;
            }
            Err(err) => {
                let next_attempt = item.attempts.saturating_add(1);
                let next_at = retry_delay_minutes(next_attempt, err.is_permanent())
                    .map(|minutes| Utc::now() + chrono::Duration::minutes(minutes));
                let permanent = next_at.is_none();

                state
                    .repo
                    .mark_mail_failed(item.id, &err.client_message(), next_at, permanent)
                    .await?;

                if permanent {
                    // 永久失败要显眼：多半是 SMTP 配置或收件地址的问题
                    tracing::error!(
                        mail_id = item.id,
                        template = %item.template_name,
                        code = err.code(),
                        attempts = next_attempt,
                        "邮件不再重试，已标记为永久失败"
                    );
                } else {
                    tracing::warn!(
                        mail_id = item.id,
                        attempts = next_attempt,
                        code = err.code(),
                        "邮件投递失败，稍后重试"
                    );
                }
            }
        }
    }
    Ok(sent)
}

/// 立即投递一封（注册与处置流程里已经尝试过一次，这里是队列侧的兜底入口）。
pub async fn deliver_now(state: &Arc<AppState>, mail_id: i64) -> pixora_core::Result<()> {
    let item = state
        .repo
        .find_mail(mail_id)
        .await?
        .ok_or_else(|| AppError::not_found("邮件"))?;
    if item.is_sent() {
        return Ok(());
    }
    state.deliver_outbox_mail(&item).await?;
    state.repo.mark_mail_sent(item.id, Utc::now()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_but_stays_bounded() {
        let delays: Vec<_> = (1..=6).map(|n| retry_delay_minutes(n, false)).collect();
        assert_eq!(
            delays,
            [Some(2), Some(4), Some(8), Some(16), Some(32), None]
        );
        assert_eq!(retry_delay_minutes(1, true), None);
        assert_eq!(retry_delay_minutes(0, false), None);
        assert_eq!(retry_delay_minutes(i32::MAX, false), None);
    }
}
