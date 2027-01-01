#[cfg(host = "codex")]
use base64::Engine;
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::{SystemTime, UNIX_EPOCH},
};
use windows::{
    core::{w, HSTRING, PCWSTR},
    Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};
#[cfg(host = "codex")]
#[path = "../codex/index.rs"]
mod agent;
mod extensions;
#[cfg(not(host = "deepseek"))]
mod io;
#[cfg(not(host = "deepseek"))]
mod live;
#[cfg(not(host = "deepseek"))]
#[path = "../../../src-tauri/src/notice_text.rs"]
mod notice_text;
#[cfg(not(host = "deepseek"))]
use notice_text::instructions;
#[path = "../../../src-tauri/src/registry.rs"]
mod registry;
mod sessions {
    use super::*;
    pub fn packaged() -> &'static [Value] {
        static PLUGIN: std::sync::LazyLock<[Value; 1]> = std::sync::LazyLock::new(|| {
            let mut v: Value = serde_json::from_str(MANIFEST).unwrap();
            let policy: Value = serde_json::from_str(POLICY).unwrap();
            v.as_object_mut()
                .unwrap()
                .extend(policy.as_object().unwrap().clone());
            [v]
        });
        &*PLUGIN
    }
    pub fn packaged_by_id(id: &str) -> Option<&'static Value> {
        packaged().iter().find(|p| p["id"] == id)
    }
}
#[cfg_attr(host = "deepseek", path = "../deepseek-harness/transport.rs")]
mod transports;
type Reply = Result<Value, String>;
#[derive(Clone, serde::Deserialize)]
struct Paths {
    root: PathBuf,
    home: PathBuf,
    app: PathBuf,
}
static ISOLATED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
fn smoke() -> bool {
    cfg!(test) || ISOLATED.get().copied().unwrap_or(true)
}
fn block_on<F: std::future::Future>(f: F) -> F::Output {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    })
    .block_on(f)
}
#[cfg(not(host = "deepseek"))]
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
#[cfg(host = "claude")]
fn uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
}
#[cfg(host = "claude")]
fn control(c: char) -> bool {
    c.is_control() || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}
#[cfg(host = "claude")]
fn clean(v: &Value, max: usize) -> String {
    name(v)
        .trim()
        .chars()
        .map(|c| if control(c) { ' ' } else { c })
        .take(max)
        .collect()
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn name(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

pub fn open(target: &str) -> bool {
    unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(target),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
        .0 as usize
            > 32
    }
}
pub fn read(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}

fn dispatch(paths: &Paths, plugin: &Value, method: &str, p: &Value) -> Reply {
    if method == "discover" && p["ids"].as_array().is_some_and(Vec::is_empty) {
        return Ok(json!([]));
    }
    match method {
        "icon-license" => Ok(json!(include_str!("../ICON-LICENSE.txt"))),
        #[cfg(host = "deepseek")]
        "resumeSession" => transports::resume(&paths.home, plugin, p),
        "discover" => transports::discover(&paths.home, plugin, &p["ids"]),
        "deliver" => Ok(json!(match transports::deliver(
            &paths.home,
            plugin,
            &p["entry"],
            name(&p["text"]),
            &p["notice"],
            &AtomicBool::new(false)
        ) {
            transports::Delivery::Sent => "sent",
            #[cfg(host = "codex")]
            transports::Delivery::WaitingForPlugin => "waitingForPlugin",
            transports::Delivery::Offline => "offline",
            transports::Delivery::Unknown => "unknown",
        })),
        "extension-check" | "extension-install" | "extension-folder" => block_on(
            extensions::handle(paths.clone(), name(&plugin["id"]), method),
        ),
        _ => Err("unsupported method".into()),
    }
}
fn main() {
    let mut reader = std::io::stdin().lock();
    let mut writer = std::io::stdout().lock();
    let mut frame = || -> Option<Value> {
        let mut line = Vec::new();
        let len = reader
            .by_ref()
            .take(2097153)
            .read_until(b'\n', &mut line)
            .ok()?;
        if len == 0 || len > 2097152 {
            return None;
        }
        serde_json::from_slice(&line).ok()
    };
    let Some(init) = frame() else { return };
    if init["method"] != "init" || init["protocol"] != 1 {
        return;
    }
    let Some(plugin) = sessions::packaged_by_id(name(&init["manifest"]["id"])) else {
        return;
    };
    #[cfg(not(host = "deepseek"))]
    if init["manual"] == true {
        let Some(request) = frame() else { return };
        if request["method"] != "manual-detect" {
            return;
        }
        let target = block_on(live::Live::detect(
            name(&plugin["host"]),
            name(&request["params"]["id"]),
        ));
        let result =
            json!({"key":request["key"],"ok":true,"result":target.as_ref().map(live::Live::mode)});
        if writeln!(writer, "{result}")
            .and_then(|_| writer.flush())
            .is_err()
        {
            return;
        }
        let Some(target) = target else { return };
        let Some(request) = frame() else { return };
        if request["method"] != "manual-send" {
            return;
        }
        let ok = block_on(target.send(&request["params"]));
        let result = json!({"key":request["key"],"ok":true,"result":ok});
        let _ = writeln!(writer, "{result}").and_then(|_| writer.flush());
        return;
    }
    let paths = serde_json::from_value::<Paths>(init["paths"].clone()).unwrap_or_else(|_| {
        let root = std::env::current_dir().unwrap_or_default();
        Paths {
            home: root.clone(),
            app: root.clone(),
            root,
        }
    });
    let _ = ISOLATED.set(init["isolated"] != false);
    while let Some(req) = frame() {
        let result = dispatch(&paths, plugin, name(&req["method"]), &req["params"]);
        let response = match result {
            Ok(v) => json!({"key":req["key"],"ok":true,"result":v}),
            Err(e) => json!({"key":req["key"],"ok":false,"error":e}),
        };
        if writeln!(writer, "{response}")
            .and_then(|_| writer.flush())
            .is_err()
        {
            break;
        }
    }
}
