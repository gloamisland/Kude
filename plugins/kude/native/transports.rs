//! Native transports. The picker sees a projection of a probe, never a route.
//! Only the selected Claude process has its peer key opened, at delivery time.
use super::*;
use crate::io::io_task;
#[cfg(host = "codex")]
use base64::engine::general_purpose::STANDARD;
#[cfg(host = "claude")]
use std::collections::HashMap;
use std::collections::HashSet;
use std::{
    env,
    io::Read,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
#[cfg(host = "codex")]
use std::{thread, time::Duration};

fn filename_pid(s: &str) -> Option<u32> {
    let part = s.strip_suffix(".json")?;
    let pid = part.parse::<u32>().ok()?;
    (pid.to_string() == part && alive(pid)).then_some(pid)
}
fn local(p: &Path) -> bool {
    p.is_absolute()
        && matches!(p.components().next(),Some(std::path::Component::Prefix(x)) if matches!(x.kind(),std::path::Prefix::Disk(_)))
}
fn folder(p: &Path) -> bool {
    local(p)
        && fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && m.file_attributes() & 0x400 == 0)
}
fn home(profile: &Path, var: &str, default: &str) -> Option<PathBuf> {
    if cfg!(test) || crate::smoke() {
        return Some(profile.join(default.trim_start_matches('.')));
    }
    env::var_os(var)
        .filter(|x| !x.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|d| d.join(default)))
        .filter(|p| local(p))
}
fn alive(pid: u32) -> bool {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0;
        let live = GetExitCodeProcess(h, &mut code).is_ok() && code == 259;
        let _ = CloseHandle(h);
        live
    }
}
fn read(path: &Path, limit: u64) -> Option<(Value, u64)> {
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT,
        },
    };
    let mut f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
        .ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(f.as_raw_handle()), &mut info).ok()? }
    let meta = f.metadata().ok()?;
    if !meta.is_file()
        || info.nNumberOfLinks != 1
        || meta.file_attributes() & 0x400 != 0
        || meta.len() > limit
    {
        return None;
    }
    let mut bytes = vec![0; meta.len() as usize];
    f.read_exact(&mut bytes).ok()?;
    Some((
        serde_json::from_slice(&bytes).ok()?,
        meta.last_write_time().saturating_sub(116444736000000000) / 10000,
    ))
}
#[cfg(host = "codex")]
include!("../codex/transport.rs");
#[cfg(host = "claude")]
include!("../claude/transport.rs");

#[cfg(host = "codex")]
fn registered(profile: &Path, plugin: &str, ids: &Value) -> Reply {
    crate::registry::dispatch(profile, &json!({"op":"discover","plugin":plugin,"ids":ids}))
}
pub(super) fn discover(profile: &Path, plugin: &Value, ids: &Value) -> Reply {
    let key = name(&plugin["id"]);
    #[cfg(host = "codex")]
    let mut items = codex(profile, ids)?;
    #[cfg(host = "claude")]
    let mut items = claude(profile, ids);
    // Only a full picker scan may request optional history. Probe delivery
    // endpoints only for IDs that the native host itself reports as loaded.
    let selected = json!(items.iter().map(|r| &r["id"]).collect::<Vec<_>>());
    let extensions = crate::registry::dispatch(
        profile,
        &json!({
            "op":"discover","plugin":key,"ids":selected,"includeCatalog":ids.is_null()
        }),
    )?;
    #[cfg(host = "claude")]
    let prefer_inbox = false;
    #[cfg(host = "codex")]
    let prefer_inbox = !items.is_empty() && wants_inbox(profile, Path::new(name(&items[0]["route"]["home"])));
    for row in items.iter_mut().filter(|r| r["available"] == true) {
        let extension = array(&extensions)
            .iter()
            .find(|e| e["available"] == true && e["id"] == row["id"]);
        row["companion"] = json!(extension.is_some() || prefer_inbox);
        row["extension"] = json!(extension);
        row["detail"] = json!(match extension {
            Some(e) if e["notificationMode"] == "channel" => "已连接 Kude 扩展 · Channels 模式",
            Some(_) => "已连接 Kude 扩展 · 通过 MCP 查收",
            None if prefer_inbox => "接入时检查这条会话能否使用 Kude 插件",
            None => "终端命令收信 · 可能逐次询问权限",
        });
    }
    if ids.is_null() {
        append_history(&mut items, array(&extensions));
    }
    Ok(Value::Array(items))
}

fn append_history(items: &mut Vec<Value>, catalog: &[Value]) {
    let mut known: HashSet<String> = items.iter().map(|r| name(&r["id"]).to_owned()).collect();
    for row in catalog {
        if row["history"] == true
            && row["available"] == false
            && known.insert(name(&row["id"]).to_owned())
        {
            items.push(row.clone())
        }
    }
}

#[test]
fn host_history_cannot_replace_an_active_session() {
    let mut active = vec![json!({"id":"live","title":"active","available":true})];
    append_history(
        &mut active,
        &[
            json!({"id":"live","history":true,"available":false}),
            json!({"id":"unverified","history":true,"available":true}),
            json!({"id":"old","history":true,"available":false}),
        ],
    );
    assert_eq!(active.len(), 2);
    assert_eq!(active[0]["title"], "active");
    assert_eq!(active[1]["id"], "old");
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Delivery {
    Sent,
    #[cfg(host = "codex")]
    WaitingForPlugin,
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
        active() && crate::registry::dispatch(profile,&json!({"op":"deliver","plugin":key,"id":row["id"],"generation":reg["generation"],"packet":packet})).is_ok()
    };
    if !active() || row["available"] != true || row["history"] == true {
        return Offline;
    }
    if plugin["transport"] == "registered" {
        return if send(row) { Sent } else { Unknown };
    }
    let ext = &row["extension"];
    let action = name(&notice["action"]);
    if (row["companion"] == true) == notice.is_null() {
        return Offline;
    }
    #[cfg(host = "claude")]
    {
        include!("../claude/deliver.rs")
    }
    #[cfg(host = "codex")]
    {
        include!("../codex/deliver.rs")
    }
}
