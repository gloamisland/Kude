//! Only validated picker rows can enter the gateway's pairing state.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
pub(super) fn discover(c: &mut Core, pid: &str, plugin: &Value, ids: &Value) -> Reply {
    let key = name(&plugin["id"]);
    if plugin["transport"] == "registered" {
        return crate::registry::dispatch(
            &c.paths.home,
            &json!({"op":"discover","plugin":key,"ids":ids}),
        );
    }
    c.driver(pid, key, "discover", &json!({"ids":ids}))
}
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Delivery {
    Sent,
    WaitingForPlugin,
    Offline,
    Unknown,
}
pub(super) fn deliver(
    paths: &crate::Paths,
    plugin: &Value,
    row: &Value,
    text: &str,
    notice: &Value,
    cancel: &AtomicBool,
) -> Delivery {
    use Delivery::*;
    let key = name(&plugin["id"]);
    let active = || !cancel.load(Ordering::Acquire);
    let packet = if notice.is_null() {
        text.to_owned()
    } else {
        format!(
            "workspace-tools:{}",
            json!({"message":text,"notice":notice})
        )
    };
    let send = |reg: &Value| {
        active() && crate::registry::dispatch(&paths.home,&json!({"op":"deliver","plugin":key,"id":row["id"],"generation":reg["generation"],"packet":packet})).is_ok()
    };
    if !active() || row["available"] != true || row["history"] == true {
        return Offline;
    }
    if plugin["transport"] == "registered" {
        return if send(row) { Sent } else { Unknown };
    }

    let params = json!({"entry":row,"text":text,"notice":notice});
    let result =
        crate::driver_process::process_delivery(&paths.home, &plugin["record"], &params, cancel);
    match result.as_ref().ok().and_then(Value::as_str) {
        Some("sent") => Sent,
        Some("waitingForPlugin") if notice["handshake"] == true => WaitingForPlugin,
        Some("offline") => Offline,
        _ => Unknown,
    }
}
