//! 邮件投递的对外说明。
//!
//! 发件箱本身在 `pixora-repo`（落库）+ `pixora-queue`（重试），这里只放
//! 「这一次请求里邮件到底出去没有」这一个结论——管理员点「发重置邮件」
//! 之后要看到的正是它，而不是一句无条件的「已发送」。

/// 参数含本次失败。最多共尝试六次，首次投递和后台队列使用相同退避规则。
pub fn retry_delay_minutes(attempt: i32, permanent: bool) -> Option<i64> {
    const DELAYS: [i64; 5] = [2, 4, 8, 16, 32];
    if permanent || attempt < 1 {
        return None;
    }
    DELAYS.get((attempt - 1) as usize).copied()
}

/// 一次投递的结果。
#[derive(Debug, Clone, serde::Serialize)]
pub struct MailDelivery {
    /// 本次投递是否成功。失败时的重试状态见 detail。
    pub delivered: bool,
    /// 没投成功的原因，给管理员看的人话
    pub detail: Option<String>,
}

impl MailDelivery {
    /// 界面上一句话：投出去了，或者说明为什么还在排队。
    pub fn describe(&self) -> String {
        match (self.delivered, self.detail.as_deref()) {
            (true, _) => "邮件已投递".to_string(),
            (false, Some(detail)) => detail.to_string(),
            (false, None) => "邮件已留在发件箱，稍后自动重试".to_string(),
        }
    }
}
