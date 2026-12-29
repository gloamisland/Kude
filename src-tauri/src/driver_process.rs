//! Bounded, versioned stdio transport for trusted desktop adapters and explicitly
//! installed local drivers. Only legacy JavaScript modules use a Node worker.
use crate::{engine::*, service::Reply};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
const MAX: u64 = 2 * 1024 * 1024;
pub(crate) fn runtime() -> Option<PathBuf> {
    let node = std::env::var_os("KUDE_DRIVER_RUNTIME").map(PathBuf::from);
    node.into_iter()
        .chain(
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .map(|d| d.join("node.exe")),
        )
        .find(|p| {
            p.is_absolute()
                && p.file_name()
                    .is_some_and(|f| f.eq_ignore_ascii_case("node.exe"))
                && p.is_file()
        })
}
fn command() -> Result<Command, String> {
    let exe = runtime().ok_or("此第三方 JavaScript 插件需要 Node.js，请先安装或改用注册式插件")?;
    let worker = include_str!("../../gateway/plugin-worker.mjs")
        .split_once('\n')
        .unwrap()
        .1;
    let bootstrap = r#"
 import {createInterface} from 'node:readline'
 process.connected=true
 process.send=x=>process.stdout.write(JSON.stringify(x)+'\n')
 const lines=createInterface({input:process.stdin})
 lines.on('line',s=>process.emit('message',JSON.parse(s)))
 lines.on('close',()=>process.emit('disconnect'))
 "#;
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .args([
            "--input-type=module",
            "-e",
            &format!(
                "{}\n{}\n{}",
                include_str!("../../sdk/index.mjs"),
                worker,
                bootstrap
            ),
        ])
        .creation_flags(0x08000000);
    configure(&mut cmd);
    Ok(cmd)
}
fn configure(cmd: &mut Command) {
    cmd.env_clear().creation_flags(0x08000000);
    if let Some(home) = dirs::home_dir() {
        cmd.current_dir(home);
    }
    for key in [
        "SystemRoot",
        "WINDIR",
        "PATH",
        "PATHEXT",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "HOME",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "XDG_RUNTIME_DIR",
        "XDG_CONFIG_HOME",
    ] {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }
}
pub fn run() -> i32 {
    command()
        .ok()
        .and_then(|mut c| c.status().ok())
        .and_then(|s| s.code())
        .unwrap_or(1)
}
struct Driver {
    child: Child,
    send: mpsc::SyncSender<Value>,
    rx: mpsc::Receiver<Value>,
    seq: u64,
}
impl Drop for Driver {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Driver {
    fn start(mut cmd: Command, init: Value) -> Result<Self, String> {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动本机驱动")?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let (send, recv) = mpsc::sync_channel::<Value>(4);
        thread::spawn(move || {
            for v in recv {
                if writeln!(input, "{v}").and_then(|_| input.flush()).is_err() {
                    break;
                }
            }
        });
        let (tx, rx) = mpsc::sync_channel(2);
        thread::spawn(move || loop {
            let mut line = vec![];
            if output
                .by_ref()
                .take(MAX + 1)
                .read_until(b'\n', &mut line)
                .is_err()
                || line.len() as u64 > MAX
            {
                break;
            }
            let Ok(v) = serde_json::from_slice::<Value>(&line) else {
                break;
            };
            if tx.try_send(v).is_err() {
                break;
            }
        });
        let drv = Self {
            child,
            send,
            rx,
            seq: 0,
        };
        drv.send.try_send(init).map_err(|_| "无法初始化驱动")?;
        Ok(drv)
    }
    fn request(&mut self, method: &str, params: &Value) -> Reply {
        self.call(method, params, Duration::from_secs(8), None, false)
    }
    fn call(
        &mut self,
        method: &str,
        params: &Value,
        deadline: Duration,
        cancel: Option<&std::sync::atomic::AtomicBool>,
        trusted: bool,
    ) -> Reply {
        if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Acquire)) {
            return Err("操作已取消".into());
        }
        self.seq += 1;
        self.send
            .try_send(json!({"method":method,"params":params,"key":self.seq}))
            .map_err(|_| "驱动已退出")?;
        let start = std::time::Instant::now();
        let r = loop {
            if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Acquire)) {
                return Err("操作已取消".into());
            }
            let remaining = deadline
                .checked_sub(start.elapsed())
                .ok_or("插件等待超时")?;
            match self.rx.recv_timeout(if cancel.is_some() {
                remaining.min(Duration::from_millis(75))
            } else {
                remaining
            }) {
                Ok(v) => break v,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("插件已退出或响应无效".into()),
            }
        };
        if r["key"] != self.seq || r["ok"] != true || r.get("result").is_none() {
            if trusted && r["key"] == self.seq && r["ok"] == false {
                return Err(r["error"]
                    .as_str()
                    .unwrap_or("插件操作失败")
                    .chars()
                    .take(300)
                    .collect());
            }
            return Err("插件操作失败".into());
        }
        Ok(r["result"].clone())
    }
}
pub(crate) const PROCESS_LIMIT: u64 = 64 * 1024 * 1024;
pub(crate) fn file_name(sha: &str, manifest: &Value) -> String {
    format!(
        "{sha}.{}",
        if manifest["transport"] == "process" {
            "exe"
        } else {
            "mjs"
        }
    )
}
pub(crate) fn preflight(home: &Path, record: &Value) -> Result<(), String> {
    let v = native(home, record)?.request("discover", &json!({"ids":[]}))?;
    if !v.is_array() {
        return Err("插件未能正常启动，原来的版本保持不变".into());
    }
    Ok(())
}
fn native(home: &Path, record: &Value) -> Result<Driver, String> {
    start_native(home, record, false)
}
fn start_native(home: &Path, record: &Value, manual: bool) -> Result<Driver, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let m = &record["manifest"];
    let digest = name(&record["sha256"]);
    if digest.len() != 64
        || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        || m["transport"] != "process"
    {
        return Err("无效的插件".into());
    }
    let file = if record["managed"] == true {
        crate::packages::executable(home, record)?
    } else {
        home.join("drivers").join(file_name(digest, m))
    };
    let parent = file.parent().ok_or("插件目录不可用")?.to_path_buf();
    let bad = "插件校验失败，请重新安装";
    for p in [&parent, &file] {
        if std::fs::symlink_metadata(p)
            .map_err(|_| bad)?
            .file_attributes()
            & 0x400
            != 0
        {
            return Err(bad.into());
        }
    }
    let mut lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&file)
        .map_err(|_| bad)?;
    let mut bytes = vec![];
    (&mut lock)
        .take(PROCESS_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| bad)?;
    if bytes.len() as u64 > PROCESS_LIMIT || hash(&bytes) != digest {
        return Err(bad.into());
    }
    let mut cmd = Command::new(file);
    configure(&mut cmd);
    cmd.current_dir(parent);
    let mut init = json!({"method":"init","protocol":1,"manifest":m});
    if record["managed"] == true {
        if let Some(policy) = crate::catalog::packaged_by_id(name(&m["id"])) {
            let root = std::env::current_exe()
                .ok()
                .and_then(|x| x.parent().map(Path::to_owned))
                .ok_or("无法定位应用")?;
            init["paths"] = json!({"root":root,"home":home,"app":root.join("resources/app")});
            init["isolated"] = json!(crate::smoke() || cfg!(test));
            init["manual"] = json!(manual);
            for key in list(&policy["environment"])
                .iter()
                .chain(list(&policy["manualEnvironment"]).iter().filter(|_| manual))
                .filter_map(Value::as_str)
                .chain([
                    "SYSTEMDRIVE",
                    "COMSPEC",
                    "OS",
                    "HTTP_PROXY",
                    "HTTPS_PROXY",
                    "NO_PROXY",
                ])
            {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
        }
    }
    Driver::start(cmd, init)
}
#[derive(Default)]
pub struct Pool {
    live: HashMap<String, Driver>,
    pub installed: crate::packages::Records,
    pub unloaded: std::collections::BTreeSet<String>,
}
impl Pool {
    pub fn load(db: &rusqlite::Connection) -> Result<Self, String> {
        use rusqlite::OptionalExtension;
        let data = db
            .query_row(
                "SELECT data FROM ui_preferences WHERE scope='unloaded-adapters'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| "无法读取本机插件设置")?;
        Ok(Self {
            installed: crate::packages::load(db)?,
            unloaded: serde_json::from_str(data.as_deref().unwrap_or("[]"))
                .map_err(|_| "本机插件设置已损坏")?,
            ..Default::default()
        })
    }
    pub fn stop(&mut self, id: &str) {
        if let Some(row) = self.installed.get(id) {
            self.live.remove(&row.to_string());
        }
    }
    pub fn remove(&mut self, record: &Value) {
        self.live.remove(&record.to_string());
    }
    pub fn call(&mut self, home: &Path, record: &Value, method: &str, params: &Value) -> Reply {
        let key = record.to_string();
        if !self.live.contains_key(&key) && record["manifest"]["transport"] == "process" {
            self.live.insert(key.clone(), native(home, record)?);
        }
        if !self.live.contains_key(&key) {
            let digest = name(&record["sha256"]);
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("无效的驱动摘要".into());
            }
            let path = home.join("drivers").join(format!("{digest}.mjs"));
            let mut bytes = vec![];
            std::fs::File::open(path)
                .and_then(|f| f.take(1048577).read_to_end(&mut bytes))
                .map_err(|_| "无法读取驱动")?;
            if bytes.len() > 1048576 || hash(&bytes) != digest {
                return Err("驱动校验失败，请重新安装".into());
            }
            self.live
                .insert(key.clone(), Driver::start(command()?,json!({"method":"init","manifest":record["manifest"],"source":STANDARD.encode(&bytes)}))?);
        }
        let r = self.live.get_mut(&key).unwrap().request(method, params);
        if r.is_err() {
            self.live.remove(&key);
        }
        r
    }
}

pub(crate) fn process_delivery(
    home: &Path,
    record: &Value,
    params: &Value,
    cancel: &std::sync::atomic::AtomicBool,
) -> Reply {
    if cancel.load(std::sync::atomic::Ordering::Acquire) {
        return Err("操作已取消".into());
    }
    let limit = if record["managed"] == true
        && crate::catalog::packaged_by_id(name(&record["manifest"]["id"])).is_some()
    {
        120
    } else {
        20
    };
    native(home, record)?.call(
        "deliver",
        params,
        Duration::from_secs(limit),
        Some(cancel),
        false,
    )
}
pub fn check_extension(manifest: &Value, method: &str) -> Result<(), String> {
    if manifest["transport"] == "process"
        && matches!(name(&manifest["extension"]), "install" | "manage")
        && (matches!(method, "extension-check" | "extension-install")
            || (method == "extension-uninstall" && manifest["extension"] == "manage"))
    {
        Ok(())
    } else {
        Err("插件不支持此操作".into())
    }
}
// Driver replacement and host installation are mutually exclusive for one tool.
// Different profiles and different tools can proceed independently.
static MANAGING: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::LazyLock::new(Default::default);
pub(crate) struct Management(PathBuf);
impl Management {
    pub(crate) fn acquire(home: &Path, id: &str) -> Result<Self, String> {
        let key = home.join(id);
        if !MANAGING
            .lock()
            .map_err(|_| "插件管理不可用")?
            .insert(key.clone())
        {
            return Err("正在管理该插件，请稍后再试".into());
        }
        Ok(Self(key))
    }
}
impl Drop for Management {
    fn drop(&mut self) {
        if let Ok(mut active) = MANAGING.lock() {
            active.remove(&self.0);
        }
    }
}
pub fn extension(home: &Path, record: &Value, method: &str) -> Reply {
    let m = &record["manifest"];
    let id = name(&m["id"]);
    let bundled = record["managed"] == true && crate::catalog::packaged_by_id(id).is_some();
    if method != "extension-folder" || !bundled {
        check_extension(m, method)?;
    }
    let _guard = Management::acquire(home, id)?;
    let v =
        native(home, record)?.call(method, &json!({}), Duration::from_secs(65), None, bundled)?;
    let state = name(&v["state"]);
    if !(matches!(
        state,
        "missing"
            | "installed"
            | "update"
            | "restart"
            | "unavailable"
            | "absent"
            | "manual"
            | "init"
            | "disabled"
            | "repair"
    ) || (method == "extension-folder" && state == "folder"))
    {
        return Err("插件返回的安装状态无效".into());
    }
    let mut reply = json!({"state":state});
    for field in ["version", "available"] {
        if let Some(v) = v[field]
            .as_str()
            .filter(|s| s.len() <= 64 && !s.chars().any(char::is_control))
        {
            reply[field] = json!(v)
        }
    }
    Ok(reply)
}

pub(crate) struct Manual {
    child: Driver,
    pub mode: String,
}
impl Manual {
    pub fn detect(home: &Path, host: &str, id: &str) -> Option<Self> {
        let plugin = crate::catalog::manual(host)?;
        let db = crate::store::open(home).ok()?;
        let records = crate::packages::load(&db).ok()?;
        let mut child = start_native(home, records.get(name(&plugin["id"]))?, true).ok()?;
        let mode = child.request("manual-detect", &json!({"id":id})).ok()?;
        if !mode.is_string() || !list(&plugin["pushModes"]).contains(&mode) {
            return None;
        }
        Some(Self {
            child,
            mode: name(&mode).into(),
        })
    }
    pub fn send(mut self, ticket: &Value) -> bool {
        let params = json!({"noticeId":ticket["noticeId"],"answerOnce":ticket["answerOnce"]});
        self.child
            .call("manual-send", &params, Duration::from_secs(15), None, true)
            .is_ok_and(|v| v == true)
    }
}
