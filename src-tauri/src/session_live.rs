//! Compatibility for a manually paired session. Keep the probed route inside
//! a single adapter process until the gateway authorizes the one-shot delivery.
use crate::driver_process::Manual;
pub(super) use crate::notice_text::instructions;
use serde_json::Value;
pub(super) struct Live(Manual);
impl Live {
    pub(super) async fn detect(home: &std::path::Path, host: &str, id: &str) -> Option<Self> {
        let home = home.to_owned();
        let host = host.to_owned();
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || Manual::detect(&home, &host, &id).map(Self))
            .await
            .ok()?
    }
    pub(super) fn mode(&self) -> &str {
        &self.0.mode
    }
    pub(super) async fn send(self, ticket: &Value) -> bool {
        let ticket = ticket.clone();
        tokio::task::spawn_blocking(move || self.0.send(&ticket))
            .await
            .unwrap_or(false)
    }
}
