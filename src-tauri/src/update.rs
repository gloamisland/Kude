use crate::{
    window,
    window::{dispatch, read, write},
    Desktop, Paths, VERSION,
};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use windows::Win32::{
    Foundation::{CloseHandle, WAIT_TIMEOUT},
    System::{
        Com::CoCreateGuid,
        Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    },
};

fn random() -> String {
    format!("{:?}", unsafe { CoCreateGuid().unwrap() }).to_ascii_lowercase()
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub(crate) fn newer(a: &str, b: &str) -> bool {
    fn parse(s: &str) -> Option<[u32; 3]> {
        let nums: Vec<u32> = s
            .split('.')
            .map(|s| s.parse().ok())
            .collect::<Option<_>>()?;
        nums.try_into().ok()
    }
    matches!((parse(a),parse(b)),(Some(a),Some(b)) if a>b)
}
fn alive(value: &Value) -> bool {
    let Some(pid) = value.as_u64().and_then(|n| u32::try_from(n).ok()) else {
        return false;
    };
    unsafe {
        let Ok(p) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else {
            return false;
        };
        let running = WaitForSingleObject(p, 0) == WAIT_TIMEOUT;
        let _ = CloseHandle(p);
        running
    }
}
pub struct Update {
    _lock: File,
    dir: PathBuf,
    nonce: String,
    request: Mutex<Option<Value>>,
    reason: Mutex<String>,
    checking: Mutex<Option<Instant>>,
}
fn claim(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .share_mode(0)
        .open(path.join("desktop.lock"))
}
pub fn acquire(paths: &Paths) -> Result<Option<Update>, String> {
    let dir = &paths.home;
    let owner = dir.join("desktop-owner.json");
    let old = read(&owner);
    if old["protocol"] == 1 && old["version"] == "0.65.0" && alive(&old["pid"]) {
        return Err("请退出正在运行的旧版 Kude 后重试。".into());
    }
    // A native relaunch can arrive after finish removed the owner record
    // but before Windows released the previous process's exclusive handle.
    let mut acquired = claim(dir);
    if old["pid"].is_null() {
        for _ in 0..60 {
            if !matches!(&acquired, Err(e) if e.raw_os_error() == Some(32)) || owner.is_file() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
            acquired = claim(dir);
        }
    }
    let lock = match acquired {
        Ok(v) => v,
        Err(e) if e.raw_os_error() == Some(32) => {
            if old["protocol"] != 2 || !alive(&old["pid"]) {
                return Ok(None);
            }
            let id = random();
            let data = json!({"nonce":old["nonce"],"id":id,"pid":std::process::id(),"version":VERSION,"expires":now()+300,
               "reveal":std::env::args().any(|a|a=="--island"||a=="--enable-island"),"save":std::env::args().any(|a|a=="--enable-island")});
            if !write(&dir.join("desktop-request.json"), data) {
                return Err("无法联系正在运行的 Kude".into());
            }
            if !newer(VERSION, old["version"].as_str().unwrap_or("")) {
                return Ok(None);
            }
            let state = dir.join("desktop-response.json");
            let mut until = Instant::now() + Duration::from_secs(15);
            let mut accepted = false;
            while Instant::now() < until {
                let value = read(&state);
                if value["id"] == id && value["nonce"] == old["nonce"] {
                    if value["status"] == "cancel" {
                        return Ok(None);
                    }
                    if value["status"] == "accept" && !accepted {
                        accepted = true;
                        until = Instant::now() + Duration::from_secs(40);
                    }
                    if value["status"] == "pending"
                        && !accepted
                        && now() < value["expires"].as_u64().unwrap_or(0)
                    {
                        until = Instant::now() + Duration::from_secs(5)
                    }
                }
                if accepted && !alive(&old["pid"]) {
                    break;
                }
                thread::sleep(Duration::from_millis(150))
            }
            if !accepted || alive(&old["pid"]) {
                return Ok(None);
            }
            claim(dir).map_err(|_| "另一客户端已接手当前项目")?
        }
        Err(_) => return Err("无法打开 Kude 数据目录".into()),
    };
    Ok(Some(Update {
        _lock: lock,
        dir: dir.clone(),
        nonce: random(),
        request: Mutex::new(None),
        reason: Mutex::new(String::new()),
        checking: Mutex::new(None),
    }))
}
impl Update {
    fn respond(&self, q: &Value, status: &str) {
        write(
            &self.dir.join("desktop-response.json"),
            json!({"nonce":self.nonce,"id":q["id"],"status":status,"expires":q["expires"]}),
        );
    }
    pub fn detail(&self) -> Value {
        let pending = self.request.lock().unwrap();
        if let Some(q) = pending.as_ref() {
            json!({"version":q["version"],"reason":*self.reason.lock().unwrap()})
        } else {
            Value::Null
        }
    }
    pub fn cancel(&self, app: &AppHandle) {
        if let Some(q) = self.request.lock().unwrap().take() {
            self.checking.lock().unwrap().take();
            self.respond(&q, "cancel")
        }
        dispatch(app, "update-pending", json!({"version":""}));
    }
    pub fn inform(&self, app: &AppHandle, reason: &str) {
        *self.reason.lock().unwrap() = reason.into();
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_enabled(true);
        }
        window::show(app);
        dispatch(app, "update-pending", self.detail());
    }
    pub fn check(&self, app: &AppHandle) {
        let pending = self.request.lock().unwrap().clone();
        if let Some(q) = pending {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_enabled(false);
            }
            *self.checking.lock().unwrap() = Some(Instant::now());
            dispatch(app, "check-update", q["id"].clone());
        }
    }
    pub fn valid(&self, id: &Value) -> bool {
        let matched = self.request.lock().unwrap().as_ref().is_some_and(|q| {
            q["id"] == *id && alive(&q["pid"]) && q["expires"].as_u64().unwrap_or_default() > now()
        });
        matched && self.checking.lock().unwrap().take().is_some()
    }
    pub fn finish(&self, auto: bool) {
        if let Some(q) = self.request.lock().unwrap().take() {
            self.respond(&q, if auto { "accept" } else { "cancel" })
        }
        let _ = std::fs::remove_file(self.dir.join("desktop-owner.json"));
    }
    pub fn publish(&self, app: AppHandle) {
        write(
            &self.dir.join("desktop-owner.json"),
            json!({"protocol":2,"pid":std::process::id(),"nonce":self.nonce,"version":VERSION}),
        );
        let bench = crate::benchmark();
        thread::spawn(move || {
            let state = app.state::<Desktop>();
            let u = &state.update;
            let file = u.dir.join("desktop-request.json");
            loop {
                thread::sleep(Duration::from_millis(if bench { 150 } else { 550 }));
                if bench && u.dir.join("benchmark-stop").is_file() {
                    crate::quit(&app, false);
                    break;
                }
                let expired = u.request.lock().unwrap().as_ref().is_some_and(|v| {
                    v["expires"].as_u64().unwrap_or_default() <= now() || !alive(&v["pid"])
                });
                // No reply from the renderer must never cause an update or leave it disabled.
                let timed_out = u
                    .checking
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|t| t.elapsed() > Duration::from_secs(4));
                if expired || timed_out {
                    u.cancel(&app);
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.set_enabled(true);
                    }
                }
                if !file.is_file() {
                    continue;
                }
                let v = read(&file);
                let _ = std::fs::remove_file(&file);
                if v["nonce"] != u.nonce {
                    continue;
                }
                let version = v["version"].as_str().unwrap_or("");
                if !newer(version, VERSION) {
                    window::show(&app);
                    if v["reveal"] == true {
                        let _ = crate::tray::toggle(&app, true, v["save"] == true);
                        crate::island::reveal(&app)
                    }
                    continue;
                }
                let expiry = v["expires"].as_u64().unwrap_or(0);
                if expiry <= now()
                    || expiry > now() + 301
                    || !alive(&v["pid"])
                    || u.request.lock().unwrap().is_some()
                {
                    u.respond(&v, "cancel");
                    continue;
                }
                u.respond(&v, "pending");
                *u.request.lock().unwrap() = Some(v);
                u.check(&app);
            }
        });
    }
}
#[test]
fn monotonic() {
    assert!(newer("0.10.0", "0.9.1"));
    assert!(!newer("0.65.1", "0.65.1"));
    assert!(!newer("0.1.0", "0.2.0"));
    assert!(!newer("latest", "0.2.0"));
}

pub(crate) fn install_root() -> Option<PathBuf> {
    if crate::smoke() || crate::benchmark() {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let key = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Kude")
        .ok()?;
    let location: String = key.get_value("InstallLocation").ok()?;
    matching_root(Path::new(location.trim_matches('"')), &exe)
}

fn matching_root(root: &Path, exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    (exe.ends_with("Kude.exe")
        && dir.canonicalize().ok()? == root.canonicalize().ok()?
        && dir.join("uninstall.exe").is_file())
    .then(|| dir.to_owned())
}

#[test]
fn portable_copies_do_not_update_the_installed_app() {
    let root = std::env::temp_dir().join(random());
    std::fs::create_dir(&root).unwrap();
    let exe = root.as_path().join("Kude.exe");
    assert!(matching_root(root.as_path(), &exe).is_none());
    std::fs::write(root.as_path().join("uninstall.exe"), b"fixture").unwrap();
    assert_eq!(
        matching_root(root.as_path(), &exe).as_deref(),
        Some(root.as_path())
    );
    assert!(matching_root(root.as_path(), &root.as_path().join("portable/Kude.exe")).is_none());
    std::fs::remove_dir_all(root).unwrap();
}
