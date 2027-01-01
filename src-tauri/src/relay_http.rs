//! Desktop relay HTTP transport. No general-purpose URL or header forwarding.
use reqwest::{redirect::Policy, Client, Url};
use serde_json::{json, Value};
use std::{sync::OnceLock, time::Duration};

const LIMIT: usize = 8 * 1024 * 1024;
static CLIENT: OnceLock<Option<Client>> = OnceLock::new();

fn target(base: &str, route: &str) -> Option<Url> {
    if !matches!(
        route,
        "projects"
            | "projects/resume"
            | "invites/check"
            | "invites"
            | "invites/list"
            | "invites/revoke"
            | "invites/replace"
            | "discussions/claim"
            | "device/label"
            | "device/link"
            | "identity"
            | "admin/transfer"
            | "join"
            | "membership"
            | "revoke"
            | "members"
            | "library"
            | "git"
            | "refs"
            | "refs/compare"
    ) {
        return None;
    }
    let url = Url::parse(&format!("{}/v1/{route}", base.trim_end_matches('/'))).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return None;
    }
    match (url.scheme(), url.host_str()?) {
        ("https", _) | ("http", "127.0.0.1" | "localhost" | "[::1]") => Some(url),
        _ => None,
    }
}

fn category(err: reqwest::Error) -> &'static str {
    if err.is_timeout() {
        return "ETIMEDOUT";
    }
    let mut cause = std::error::Error::source(&err);
    while let Some(e) = cause {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            match io.kind() {
                std::io::ErrorKind::ConnectionRefused => return "ECONNREFUSED",
                std::io::ErrorKind::ConnectionReset => return "ECONNRESET",
                _ => {}
            }
        }
        cause = e.source();
    }
    "NETWORK"
}

async fn exchange(p: &Value) -> Result<Value, &'static str> {
    let url = target(
        p["url"].as_str().ok_or("URL")?,
        p["endpoint"].as_str().ok_or("URL")?,
    )
    .ok_or("URL")?;
    let client = CLIENT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(12))
                .build()
                .ok()
        })
        .as_ref()
        .ok_or("NETWORK")?;
    let mut request = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(p["input"].to_string());
    if let Some(token) = p["token"].as_str() {
        request = request.bearer_auth(token)
    }
    let mut res = request.send().await.map_err(category)?;
    if res.status().is_redirection() {
        return Err("REDIRECT");
    }
    let recovery = res
        .headers()
        .get("x-enrollment-recovery")
        .is_some_and(|v| v == "1");
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(category)? {
        if bytes.len() + chunk.len() > LIMIT {
            return Err("RESPONSE");
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "RESPONSE")?;
    Ok(json!({"ok":res.status().is_success(),"value":value,"recovery":recovery}))
}
pub async fn post(p: &Value) -> Value {
    exchange(p)
        .await
        .unwrap_or_else(|code| json!({"transport":code}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relay_routes() {
        assert_eq!(
            target("https://example.org/team", "refs/compare")
                .unwrap()
                .path(),
            "/team/v1/refs/compare"
        );
        for base in [
            "http://remote.invalid",
            "https://user:pass@host",
            "https://host?query",
            "https://host#fragment",
        ] {
            assert!(target(base, "projects").is_none());
        }
        assert!(target("http://[::1]:4860", "invites/check").is_some());
        assert!(target("https://host", "discussions/claim").is_some());
        assert!(target("https://host", "discussions/unknown").is_none());
        assert!(target("https://host", "../other").is_none());
    }
}
