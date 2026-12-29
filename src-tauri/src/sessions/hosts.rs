//! Native transports. The picker sees a projection of a probe, never a route.
//! Only the selected Claude process has its peer key opened, at delivery time.
use super::*;
use crate::engine::io_task;
use base64::engine::general_purpose::STANDARD;
use std::{
    env,
    io::Read,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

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
fn filename_pid(s: &str) -> Option<u32> {
    let part = s.strip_suffix(".json")?;
    let pid = part.parse::<u32>().ok()?;
    (pid.to_string() == part && alive(pid)).then_some(pid)
}
fn key_files(dir: &Path, pid: u32) -> Vec<PathBuf> {
    let prefix = format!("{pid}.");
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| {
            let file = f.file_name();
            let part = file.to_str()?.strip_prefix(&prefix)?.strip_suffix(".key")?;
            ((8..=128).contains(&part.len())
                && part.bytes().all(|b| b.is_ascii_hexdigit())
                && f.file_type().ok()?.is_file())
            .then(|| f.path())
        })
        .take(17)
        .collect()
}
fn instance(data: &Value) -> Value {
    json!([
        data["pid"],
        data["sessionId"],
        data["procStart"],
        data["pidDomain"],
        data["messagingSocketPath"],
        data["peerProtocol"]
    ])
}
fn claude(profile: &Path, ids: &Value) -> Vec<Value> {
    let Some(dir) = home(profile, "CLAUDE_CONFIG_DIR", ".claude") else {
        return vec![];
    };
    let root = dir.join("sessions");
    if !folder(&dir) || !folder(&root) {
        return vec![];
    }
    let mut found = HashMap::<String, Value>::new();
    for file in fs::read_dir(&root).into_iter().flatten().flatten() {
        let Some(pid) = file.file_name().to_str().and_then(filename_pid) else {
            continue;
        };
        let Some((r, mtime)) = read(&file.path(), 65536) else {
            continue;
        };
        let id = name(&r["sessionId"]).to_ascii_lowercase();
        if r["pid"] != pid
            || !uuid(&id)
            || ids.as_array().is_some_and(|s| !s.iter().any(|v| v == &id))
        {
            continue;
        }
        let cwd = clean(&r["cwd"], 1024);
        let mut title = clean(&r["name"], 128);
        if title.is_empty() {
            title = Path::new(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Claude Code · {}", &id[28..]));
        }
        let count = key_files(&root, pid).len();
        let detail = if !r["messagingSocketPath"].is_string() {
            "当前会话未启用本机收信"
        } else if r["peerProtocol"] != 1 {
            "当前版本的收信协议不受支持"
        } else if count == 0 {
            "未找到本机收信授权"
        } else if count > 16 {
            "本机收信授权记录过多，请在原客户端重新打开会话后再试"
        } else if io_task("pipe", &json!({"path":r["messagingSocketPath"]})).is_err() {
            "本机收信通道已断开"
        } else {
            ""
        };
        let mut row = json!({"id":id,"title":title,"cwd":cwd,"updatedAt":r["updatedAt"].as_u64().filter(|n|*n>0).unwrap_or(mtime),
            "busy":r["status"]=="busy","awaitingPermission":r["status"]=="waiting" && r["waitingFor"]=="permission prompt",
            "available":detail.is_empty(),"detail":detail,"pid":pid,"instance":instance(&r)});
        if let Some(prior) = found.get(&id) {
            if prior["duplicate"] == true || !detail.is_empty() {
                continue;
            }
            if prior["available"] == true {
                row["available"] = json!(false);
                row["duplicate"] = json!(true);
                row["detail"] = json!("同一会话已在多个进程打开，请保留一个");
            }
        }
        found.insert(id, row);
    }
    found.into_values().collect()
}
fn claude_target(profile: &Path, row: &Value) -> Option<(Value, String)> {
    let pid = u32::try_from(row["pid"].as_u64()?).ok()?;
    let dir = home(profile, "CLAUDE_CONFIG_DIR", ".claude")?;
    let root = dir.join("sessions");
    if !folder(&dir) || !folder(&root) {
        return None;
    }
    let current = || {
        let (record, _) = read(&root.join(format!("{pid}.json")), 65536)?;
        (record["peerProtocol"] == 1 && instance(&record) == row["instance"] && alive(pid))
            .then_some(record)
    };
    let data = current()?;
    io_task("pipe", &json!({"path":data["messagingSocketPath"]})).ok()?;
    let keys = key_files(&root, pid);
    if keys.len() > 16 {
        return None;
    }
    let mut token = None;
    for file in &keys {
        let (key, _) = read(file, 4096)?;
        if !key["pidDomain"].is_null() && key["pidDomain"] != data["pidDomain"] {
            continue;
        }
        let start = if key["procStartFt"].is_null() {
            &key["procStart"]
        } else {
            &key["procStartFt"]
        };
        let scalar = |v: &Value| {
            v.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string())
        };
        if !start.is_null() && !data["procStart"].is_null() {
            if scalar(start) != scalar(&data["procStart"]) {
                continue;
            }
        } else if keys.len() != 1 {
            continue;
        }
        if let Some(s) = key["peerToken"].as_str().filter(|s| !s.is_empty()) {
            if token.is_some()
                || s.len() > 1024
                || s.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return None;
            }
            token = Some(s.to_owned())
        }
    }
    Some((current()?["messagingSocketPath"].clone(), token?))
}
fn codex_program() -> Option<PathBuf> {
    let valid = |p: &Path| {
        local(p)
            && p.file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case("codex.exe"))
            && p.is_file()
    };
    if let Some(path) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH")
        .map(PathBuf::from)
        .filter(|p| valid(p))
    {
        return Some(path);
    }
    if let Some(path) = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .map(|p| p.join("codex.exe"))
        .find(|p| valid(p))
    {
        return Some(path);
    }
    // Desktop installations of Codex do not necessarily publish their CLI on PATH.
    let root = PathBuf::from(env::var_os("SystemRoot")?);
    if !local(&root) {
        return None;
    }
    let bin = root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output=io_task("command",&json!({"bin":bin,"args":["-NoLogo","-NoProfile","-NonInteractive","-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process -Name codex -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique"],
        "opts":{"timeout":2500,"maxBuffer":32768}})).ok()?;
    let bytes = STANDARD.decode(name(&output["stdout"])).ok()?;
    let path=regex::Regex::new(r"(?i)^[a-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[a-z0-9_.]+__2p2nqsd0c76g0\\app\\resources\\codex\.exe$").ok()?;
    std::str::from_utf8(&bytes)
        .ok()?
        .trim_start_matches('\u{feff}')
        .lines()
        .filter(|s| path.is_match(s))
        .map(PathBuf::from)
        .find(|p| valid(p))
}
fn running(profile: &Path, codex: &Path) -> bool {
    let dir = if crate::smoke() || cfg!(test) {
        profile.to_owned()
    } else {
        let Some(p) = dirs::home_dir() else {
            return false;
        };
        p
    }
    .join(".kude")
    .join("codex-active");
    folder(&dir)
        && fs::read_dir(&dir).into_iter().flatten().flatten().any(|f| {
            let Some(pid) = f.file_name().to_str().and_then(filename_pid) else {
                return false;
            };
            read(&f.path(), 8192).is_some_and(|(v, _)| v["pid"] == pid && v["home"] == json!(codex))
        })
}
fn codex(profile: &Path, ids: &Value) -> Result<Vec<Value>, String> {
    let Some(dir) = home(profile, "CODEX_HOME", ".codex") else {
        return Ok(vec![]);
    };
    if (cfg!(test) || crate::smoke())
        && env::var_os("CODEX_HOME").map(PathBuf::from).as_ref() != Some(&dir)
    {
        return Ok(vec![]);
    }
    let rows = crate::agent::discover(&json!({"driver":"codex","ids":ids}))?;
    let mut rows = array(&rows).to_vec();
    if rows.is_empty() {
        return Ok(rows);
    }
    let program = codex_program();
    let address = env::var("TANDEM_CODEX_APP_SERVER").unwrap_or_default();
    for row in &mut rows {
        let ok = program.is_some()
            && (address.is_empty()
                || io_task(
                    "loadedThread",
                    &json!({"address":address,"thread":row["id"]}),
                )
                .is_ok_and(|v| v == true));
        row["available"] = json!(ok);
        row["detail"] = json!(if program.is_none() {
            "未找到 Codex 命令行"
        } else if !ok {
            "指定的 Codex 实例未加载此会话"
        } else {
            "原线程队列"
        });
        row["route"] = json!({"program":program,"home":dir,"address":address});
    }
    Ok(rows)
}
fn registered(profile: &Path, plugin: &str, ids: &Value) -> Reply {
    crate::registry::dispatch(profile, &json!({"op":"discover","plugin":plugin,"ids":ids}))
}
pub(super) fn discover(c: &mut Core, pid: &str, plugin: &Value, ids: &Value) -> Reply {
    let profile = &c.paths.home;
    let key = name(&plugin["id"]);
    let mut items = match key {
        "claude" => claude(profile, ids),
        "codex" => codex(profile, ids)?,
        _ if plugin["transport"] == "registered" => return registered(profile, key, ids),
        _ => return c.driver(pid, key, "discover", &json!({"ids":ids})),
    };
    if items.is_empty() {
        return Ok(json!([]));
    }
    let selected = json!(items.iter().map(|r| &r["id"]).collect::<Vec<_>>());
    let extensions = registered(profile, key, &selected)?;
    let active = key == "codex" && running(profile, Path::new(name(&items[0]["route"]["home"])));
    for row in items.iter_mut().filter(|r| r["available"] == true) {
        let extension = array(&extensions).iter().find(|e| e["id"] == row["id"]);
        row["companion"] = json!(extension.is_some() || active);
        row["extension"] = json!(extension);
        row["detail"] = json!(match extension {
            Some(e) if e["notificationMode"] == "channel" => "已连接 Kude 扩展 · Channels 模式",
            Some(_) => "已连接 Kude 扩展 · 通过 MCP 查收",
            None if active => "接入后核验 Kude 扩展",
            None => "终端命令收信 · 可能逐次询问权限",
        });
    }
    Ok(Value::Array(items))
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
    if !active() || row["available"] != true {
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
    if key == "claude" {
        let Some((path, token)) = claude_target(profile, row) else {
            return Offline;
        };
        let mut content = text.to_owned();
        if !notice.is_null() {
            if !send(ext) {
                return Unknown;
            }
            if ext["notificationMode"] == "channel"
                || (ext["notificationMode"] == "silentHandshake" && notice["handshake"] == true)
            {
                return Sent;
            }
            content = format!("Kude 本机收信提醒。{action}");
        }
        if !active() {
            return Offline;
        }
        let auth = json!({"type":"auth","token":token});
        let msg = json!({"type":"user","message":{"role":"user","content":content}});
        return if io_task(
            "pipe",
            &json!({"path":path,"body":format!("{auth}\n{msg}\n")}),
        )
        .is_ok()
        {
            Sent
        } else {
            Unknown
        };
    }
    if key != "codex" {
        return Offline;
    }
    let ids = json!([row["id"]]);
    let route = &row["route"];
    let verify = || {
        active()
            && codex(profile, &ids).is_ok_and(|rs| {
                rs.len() == 1
                    && rs[0]["id"] == row["id"]
                    && rs[0]["route"] == *route
                    && rs[0]["available"] == true
            })
    };
    let mut content = text.to_owned();
    if !notice.is_null() {
        if !ext.is_null() {
            if !verify() {
                return Offline;
            }
            if !send(ext) {
                return Unknown;
            }
        } else if action != "receive" || !running(profile, Path::new(name(&route["home"]))) {
            return Offline;
        }
        content = format!("Kude 本机收信提醒。请用 Kude 插件的 {action} 工具处理本次通知。");
    }
    if !verify() {
        return Offline;
    }
    let mut args = vec![
        json!("queue"),
        json!("--thread"),
        row["id"].clone(),
        json!("--message"),
        json!(content),
    ];
    if !name(&route["address"]).is_empty() {
        args.extend([json!("--remote"), route["address"].clone()])
    }
    let mut vars = json!({});
    for k in [
        "PATH",
        "PATHEXT",
        "COMSPEC",
        "SYSTEMROOT",
        "WINDIR",
        "SYSTEMDRIVE",
        "OS",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
    ] {
        if let Ok(v) = env::var(k) {
            vars[k] = json!(v)
        }
    }
    vars["CODEX_HOME"] = route["home"].clone();
    let Ok(result) = io_task(
        "command",
        &json!({"bin":route["program"],"args":args,"opts":{"env":vars,"cwd":route["home"],"timeout":8500,"maxBuffer":65536}}),
    ) else {
        return Unknown;
    };
    if result["code"] != 0 {
        return Unknown;
    }
    if !notice.is_null() {
        let output = STANDARD.decode(name(&result["stdout"])).unwrap_or_default();
        let text = String::from_utf8_lossy(&output);
        let Some((prefix, id)) = text
            .trim()
            .trim_end_matches('.')
            .rsplit_once(" for thread ")
        else {
            return Unknown;
        };
        if !prefix.starts_with("Queued message ") || id != name(&row["id"]) {
            return Unknown;
        }
        if ext.is_null() {
            let deadline = now() + 90000;
            while active() && now() < deadline {
                let Ok(list) = registered(profile, key, &ids) else {
                    break;
                };
                if let [target] = array(&list) {
                    return if verify() && send(target) {
                        Sent
                    } else {
                        Unknown
                    };
                }
                thread::sleep(Duration::from_millis(500));
            }
            return Unknown;
        }
    }
    Sent
}
