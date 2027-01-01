use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
pub(super) fn discover(profile: &Path, plugin: &Value, ids: &Value) -> Reply {
    let mut rows = crate::registry::dispatch(
        profile,
        &json!({"op":"discover","plugin":plugin["id"],"ids":ids}),
    )?;
    for row in rows.as_array_mut().ok_or("invalid list")? {
        if row["history"] == true {
            row["canResume"] = json!(row["resumeKey"].is_string());
        }
    }
    Ok(rows)
}
pub(super) fn resume(profile: &Path, plugin: &Value, p: &Value) -> Reply {
    crate::registry::dispatch(
        profile,
        &json!({
            "op":"resume","plugin":plugin["id"],"id":p["id"],"resumeKey":p["resumeKey"]
        }),
    )
}
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Delivery {
    Sent,
    Offline,
    Unknown,
}
pub(super) fn deliver(
    profile: &Path,
    plugin: &Value,
    row: &Value,
    text: &str,
    notice: &Value,
    cancel: &AtomicBool,
) -> Delivery {
    if row["available"] != true || row["history"] == true || cancel.load(Ordering::Acquire) {
        return Delivery::Offline;
    }
    let packet = if notice.is_null() {
        text.to_owned()
    } else {
        format!(
            "workspace-tools:{}",
            json!({"message":text,"notice":notice})
        )
    };
    match crate::registry::dispatch(
        profile,
        &json!({"op":"deliver","plugin":plugin["id"],"id":row["id"],"generation":row["generation"],"packet":packet}),
    ) {
        Ok(_) => Delivery::Sent,
        Err(_) => Delivery::Unknown,
    }
}
