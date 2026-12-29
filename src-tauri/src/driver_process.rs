//! Optional SDK v1 JavaScript drivers use an external runtime. Built-in and
//! registered transports never enter this module. The gateway owns the wire
//! protocol, lifetime and timeout, not the plugin's event loop.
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
    Ok(cmd)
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
    fn start(source: &[u8], manifest: &Value) -> Result<Self, String> {
        let mut child = command()?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动第三方驱动")?;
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
        drv.send
            .try_send(json!({"method":"init","manifest":manifest,"source":STANDARD.encode(source)}))
            .map_err(|_| "无法初始化驱动")?;
        Ok(drv)
    }
    fn request(&mut self, method: &str, params: &Value) -> Reply {
        self.seq += 1;
        self.send
            .try_send(json!({"method":method,"params":params,"key":self.seq}))
            .map_err(|_| "驱动已退出")?;
        let r = self
            .rx
            .recv_timeout(Duration::from_secs(6))
            .map_err(|_| "驱动未响应或已退出")?;
        if r["key"] != self.seq || r["ok"] != true {
            return Err("驱动执行失败".into());
        }
        Ok(r["result"].clone())
    }
}
#[derive(Default)]
pub struct Pool(HashMap<String, Driver>);
impl Pool {
    pub fn remove(&mut self, record: &Value) {
        self.0.remove(&record.to_string());
    }
    pub fn call(&mut self, home: &Path, record: &Value, method: &str, params: &Value) -> Reply {
        let key = record.to_string();
        if !self.0.contains_key(&key) {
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
            self.0
                .insert(key.clone(), Driver::start(&bytes, &record["manifest"])?);
        }
        let r = self.0.get_mut(&key).unwrap().request(method, params);
        if r.is_err() {
            self.0.remove(&key);
        }
        r
    }
}
