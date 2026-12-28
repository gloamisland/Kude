use crate::{native, vault, Paths};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::AppHandle;

pub const IN_USE: &str = "另一个 Kude 实例或网关正在使用这个目录。";
pub type Reply = Result<Value, String>;
type Sender = mpsc::Sender<Reply>;
pub struct Service {
    child: Mutex<Child>,
    writer: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, Sender>>,
    serial: AtomicU64,
    pub stopping: AtomicBool,
    pub paths: Paths,
}
pub fn command(paths: &Paths, file: &str) -> Command {
    let mut cmd = Command::new(&paths.node);
    cmd.current_dir(&paths.app)
        .arg(paths.app.join("gateway").join(file))
        .env("TANDEM_HOME", &paths.home)
        .env("TANDEM_LEGACY_PROFILE", &paths.legacy)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_USE_ENV_PROXY")
        .env_remove("TANDEM_NODE")
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .creation_flags(0x08000000);
    cmd
}
impl Service {
    pub fn start(paths: Paths, handle: AppHandle) -> Result<(Arc<Self>, Value), String> {
        let mut child = command(&paths, "tauri-service.mjs")
            .env("KUDE_MCP_BINARY", std::env::current_exe().map_err(|e| e.to_string())?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动本地网关，请完整解压客户端。")?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let svc = Arc::new(Self {
            child: Mutex::new(child),
            writer: Mutex::new(input),
            pending: Mutex::new(HashMap::new()),
            serial: AtomicU64::new(1),
            stopping: AtomicBool::new(false),
            paths,
        });
        let reader = svc.clone();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut started = false;
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                match message["event"].as_str() {
                    Some("ready") => {
                        started = true;
                        let _ = tx.send(Ok(message));
                        continue;
                    }
                    Some("error") => {
                        let error = if message["code"] == "WORKSPACE_IN_USE" {
                            IN_USE
                        } else {
                            message["message"].as_str().unwrap_or("网关启动失败")
                        };
                        let _ = tx.send(Err(error.to_string()));
                        continue;
                    }
                    _ => {}
                }
                let Some(id) = message["id"].as_u64() else {
                    continue;
                };
                if message["method"].is_string() {
                    let handler = reader.clone();
                    let app = handle.clone();
                    thread::spawn(move || {
                        let p = &message["params"];
                        let value = || p["value"].as_str().ok_or("无效的凭据请求".to_string());
                        let reply = match message["method"].as_str().unwrap_or_default() {
                            "seal" => value().and_then(vault::seal).map(Value::String),
                            "open" => value()
                                .and_then(|v| vault::open(v, &handler.paths.legacy))
                                .map(Value::String),
                            method => native::handle(&app, method, p),
                        };
                        let response = match reply {
                            Ok(v) => json!({"id":id,"result":v}),
                            Err(e) => json!({"id":id,"error":e}),
                        };
                        let _ = handler.send(&response);
                    });
                } else if let Some(waiter) = reader.pending.lock().unwrap().remove(&id) {
                    let value = if let Some(error) = message["error"].as_str() {
                        Err(error.to_string())
                    } else {
                        Ok(message["result"].clone())
                    };
                    let _ = waiter.send(value);
                }
            }
            reader.pending.lock().unwrap().clear();
            drop(tx);
            if started && !reader.stopping.load(Ordering::SeqCst) {
                native::error("本地网关意外退出，请重新打开 Kude。");
                crate::exit(&handle, 1);
            }
        });
        match rx
            .recv_timeout(Duration::from_secs(60))
            .unwrap_or_else(|_| Err("本地网关未能启动。请检查数据目录和系统凭据保护。".into()))
        {
            Ok(v) => Ok((svc, v)),
            Err(e) => {
                svc.abort_startup();
                Err(e)
            }
        }
    }
    fn send(&self, data: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(data).map_err(|_| "消息格式错误")?;
        bytes.push(b'\n');
        let mut out = self.writer.lock().unwrap();
        out.write_all(&bytes)
            .and_then(|_| out.flush())
            .map_err(|_| "本地网关不可用".into())
    }
    pub fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let result = self
            .send(&json!({"id":id,"method":method,"params":params}))
            .and_then(|_| {
                rx.recv_timeout(Duration::from_secs(35))
                    .map_err(|_| "网关暂时无响应".to_string())?
            });
        self.pending.lock().unwrap().remove(&id);
        result
    }
    pub fn stop(&self, update: bool) -> Result<(), String> {
        if self.stopping.swap(true, Ordering::SeqCst) {
            return Err("正在退出".into());
        }
        let result = self.call("shutdown", json!({"update":update}));
        let error = match result {
            Ok(r) => r.as_str().unwrap_or("").to_string(),
            Err(e) => e,
        };
        if !error.is_empty()
            && self
                .child
                .lock()
                .unwrap()
                .try_wait()
                .ok()
                .flatten()
                .is_none()
        {
            self.stopping.store(false, Ordering::SeqCst);
            return Err(error);
        }
        let _ = self.child.lock().unwrap().wait();
        Ok(())
    }
    fn abort_startup(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
