use crate::{
    service, window,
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
        let result = service::command(paths, "legacy-handoff.mjs")
            .arg(VERSION)
            .status()
            .map_err(|_| "无法联系旧版客户端")?;
        match result.code() {
            Some(0) => {}
            Some(2) => return Ok(None),
            _ => return Err("无法自动切换，请保留旧版安装文件并在旧版退出后再启动。".into()),
        }
    }
    let lock = match claim(dir) {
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

// Only the per-user installer selects the active build. Never enumerate arbitrary
// sibling folders, accept a launch path over IPC, or inherit shortcut arguments.
pub(crate) fn install_root() -> Option<std::path::PathBuf> {
    if crate::smoke() || crate::benchmark() {
        return None;
    }
    let local = dirs::data_local_dir()?;
    let exe = std::env::current_exe().ok()?;
    matching_root(&local, &exe)
}

// A preference can identify this running installation, never redirect execution
// to another directory. Older installs have no location file.
fn matching_root(local: &Path, exe: &Path) -> Option<PathBuf> {
    use std::os::windows::fs::MetadataExt;
    let dir = exe.parent()?;
    let root = dir.parent()?;
    if dir.file_name()?.to_str()? != VERSION
        || !exe.file_name()?.to_str()?.eq_ignore_ascii_case("Kude.exe")
    {
        return None;
    }
    let pref = local.join("Kude/install-location.json");
    let expected = if pref.try_exists().ok()? {
        let meta = std::fs::symlink_metadata(&pref).ok()?;
        if !meta.is_file() || meta.file_attributes() & 0x400 != 0 || meta.len() > 8192 {
            return None;
        }
        PathBuf::from(read(&pref)["root"].as_str()?)
    } else {
        local.join("Programs").join("Kude")
    };
    if root.to_str()?.to_lowercase() != expected.to_str()?.to_lowercase()
        || !root.join("installed.json").is_file()
    {
        return None;
    }
    Some(root.to_owned())
}

#[test]
fn updates_stay_with_the_selected_installation() {
    let local = std::env::temp_dir().join(format!("kude-locations-{}", random()));
    let default = local.join("Programs").join("Kude");
    let custom = local.join("其他目录/Kude App");
    let exe = |dir: &Path| dir.join(VERSION).join("Kude.exe");
    for root in [&default, &custom] {
        std::fs::create_dir_all(root.join(VERSION)).unwrap();
        assert!(write(
            &root.join("installed.json"),
            json!({"version":VERSION})
        ));
    }
    assert_eq!(matching_root(&local, &exe(&default)), Some(default.clone()));
    assert!(matching_root(&local, &exe(&custom)).is_none());
    let pref = local.join("Kude/install-location.json");
    std::fs::create_dir_all(pref.parent().unwrap()).unwrap();
    assert!(write(&pref, json!({"root":custom})));
    assert_eq!(matching_root(&local, &exe(&custom)), Some(custom.clone()));
    assert!(matching_root(&local, &exe(&default)).is_none());
    assert!(matching_root(&local, &custom.join("Kude.exe")).is_none());
    assert!(write(&pref, json!({"root":".."})));
    assert!(matching_root(&local, &exe(&custom)).is_none());
    std::fs::remove_dir_all(local).unwrap();
}

fn registered(root: &Path) -> Result<Option<(String, std::path::PathBuf)>, &'static str> {
    use std::os::windows::fs::MetadataExt;
    let marker = root.join("installed.json");
    if !marker.try_exists().map_err(|_| "无法读取本机安装记录。")? {
        return Ok(None);
    }
    let invalid = "本机安装记录不完整，请重新运行安装程序。";
    let meta = std::fs::symlink_metadata(&marker).map_err(|_| invalid)?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 || meta.len() > 256 {
        return Err(invalid);
    }
    let record = read(&marker);
    let selected = record["version"].as_str().ok_or(invalid)?;
    if selected.len() > 32
        || selected.split('.').count() != 3
        || !selected
            .split('.')
            .all(|part| part.parse::<u32>().is_ok_and(|v| v.to_string() == part))
    {
        return Err(invalid);
    }
    if !newer(selected, VERSION) {
        return Ok(None);
    }
    let dir = root.join(selected);
    let directories = [
        "",
        "resources",
        "resources/app",
        "resources/runtime",
        "resources/app/gateway",
        "resources/app/dist",
    ];
    let lite = crate::runtime::is_lite(&dir);
    let files = [
        "Kude.exe",
        "resources/app/package.json",
        if lite { "resources/runtime/system-node" } else { "resources/runtime/node.exe" },
        "resources/app/gateway/tauri-service.mjs",
        "resources/app/dist/index.html",
    ];
    for (part, is_file) in directories
        .into_iter()
        .map(|p| (p, false))
        .chain(files.into_iter().map(|p| (p, true)))
    {
        let metadata = std::fs::symlink_metadata(if part.is_empty() {
            dir.clone()
        } else {
            dir.join(part)
        })
        .map_err(|_| invalid)?;
        if metadata.file_attributes() & 0x400 != 0 || metadata.is_file() != is_file {
            return Err(invalid);
        }
    }
    if lite && crate::runtime::system_node().is_err() {
        return Err("精简版需要本机 Node.js 24 或更高版本。");
    }
    if read(&dir.join("resources/app/package.json"))["version"] != selected {
        return Err(invalid);
    }
    Ok(Some((selected.to_owned(), dir.join("Kude.exe"))))
}

pub fn inspect() -> Value {
    let Some(root) = install_root() else {
        return json!({});
    };
    match registered(&root) {
        Ok(Some((version, _))) => json!({"version":version}),
        Ok(None) => json!({}),
        Err(message) => json!({"error":message}),
    }
}

pub(crate) fn prune_after_startup() {
    use std::os::windows::{fs::MetadataExt, process::CommandExt};
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        if std::env::var_os("TANDEM_HOME").is_some() {
            return;
        }
        let Some(root) = install_root() else { return };
        let dir = root.join(VERSION);
        let helper = dir.join("KudeSetup.exe");
        if read(&root.join("installed.json"))["version"] != VERSION
            || !std::fs::symlink_metadata(&helper)
                .is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0)
        {
            return;
        }
        thread::spawn(move || {
            let _ = std::process::Command::new(helper)
                .current_dir(dir)
                .arg("--prune")
                .creation_flags(0x08000000)
                .status();
        });
    });
}

pub fn launch_registered(expected: &str) -> Result<(), String> {
    let root = install_root().ok_or("无法定位安装目录。")?;
    let (version, exe) = registered(&root)?.ok_or("未找到新版，请重新检查。")?;
    if version != expected {
        return Err("已安装的版本发生变化，请重新检查。".into());
    }
    std::process::Command::new(&exe)
        .current_dir(root.join(version))
        .spawn()
        .map_err(|_| "无法启动已安装版本，请重新运行安装程序。")?;
    Ok(())
}

#[test]
fn installed_release_requires_matching_complete_newer_build() {
    let base = std::env::temp_dir().join(format!("workspace-installed-{}", random()));
    let dir = base.join("9.0.1");
    std::fs::create_dir_all(&dir).unwrap();
    let marker = base.join("installed.json");
    assert!(registered(&base).unwrap().is_none());
    for invalid in ["../9.0.1", "9.+0.1", "9.0.01", "9.0.1.exe", "G:\\x"] {
        assert!(write(&marker, json!({"version":invalid})));
        assert!(registered(&base).is_err());
    }
    assert!(write(&marker, json!({"version":VERSION})));
    assert!(registered(&base).unwrap().is_none());
    assert!(write(&marker, json!({"version":"9.0.1"})));
    assert!(registered(&base).is_err());
    for file in [
        "Kude.exe",
        "resources/runtime/node.exe",
        "resources/app/gateway/tauri-service.mjs",
        "resources/app/dist/index.html",
    ] {
        let path = dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, []).unwrap();
    }
    let manifest = dir.join("resources/app/package.json");
    assert!(write(&manifest, json!({"version":"9.0.0"})));
    assert!(registered(&base).is_err());
    assert!(write(&manifest, json!({"version":"9.0.1"})));
    assert_eq!(registered(&base).unwrap().unwrap().1, dir.join("Kude.exe"));
    std::fs::remove_dir_all(base).unwrap();
}
