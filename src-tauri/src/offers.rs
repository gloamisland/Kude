//! Local-only, unpaired handoff. No project identifiers, file paths or network access.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};

const ERR: &str = "无法访问本机成果，请检查用户目录权限。";
pub(crate) fn directory(home: &Path, create: bool) -> Result<Option<PathBuf>, String> {
    let mut p = home.to_path_buf();
    for part in [".kude", "sessions", ".offers"] {
        p.push(part);
        if create {
            match fs::create_dir(&p) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                _ => return Err(ERR.into()),
            }
        }
        match fs::symlink_metadata(&p) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_dir() && m.file_attributes() & 0x400 == 0 => (),
            _ => return Err(ERR.into()),
        }
    }
    Ok(Some(p))
}
fn record(host: &str, a: &Value) -> Option<(String, Value)> {
    let fields = a.as_object()?;
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "title" | "content" | "project" | "folder" | "reason" | "base" | "series"
        )
    }) || !(2..=40).contains(&host.len())
        || !host.as_bytes()[0].is_ascii_lowercase()
        || !host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    let line = |k: &str, max| -> Option<&str> {
        let s = match a.get(k) {
            None => "",
            Some(x) => x.as_str()?.trim(),
        };
        (s.encode_utf16().count() <= max
            && !s.chars().any(|c| {
                c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            }))
        .then_some(s)
    };
    let title = line("title", 120)?;
    let content = a["content"].as_str()?;
    if title.is_empty()
        || content.trim().is_empty()
        || content.contains('\0')
        || content.len() > 49152
    {
        return None;
    }
    let mut v = json!({"host":host,"title":title,"content":content,"project":line("project",100)?,"folder":line("folder",140)?,"reason":line("reason",240)?});
    let mut key = format!("{host}\0{title}\0{content}");
    if let Some(series) = a.get("series") {
        let s = series.as_str()?;
        if !hex_id(s, 64) {
            return None;
        }
        key.push_str(&format!("\0{s}"));
        v["series"] = series.clone();
    }
    if let Some(base) = a.get("base") {
        let n = base.as_u64().filter(|n| *n > 0 && *n <= 9007199254740991)?;
        key.push_str(&format!("\0{n}"));
        v["base"] = json!(n);
    }
    if v.to_string().len() > 65536 {
        return None;
    }
    let id = format!("{:x}", Sha256::digest(key));
    Some((id, v))
}
#[allow(dead_code)]
pub fn offer(home: &Path, host: &str, a: &Value) -> Result<Value, String> {
    stage(home, host, "", a)
}
#[allow(dead_code)]
pub fn stage(home: &Path, host: &str, session: &str, a: &Value) -> Result<Value, String> {
    if a.get("series").is_some() {
        return Err(ERR.into());
    }
    let (_, mut a) = record(host, a).ok_or("请检查标题和正文，正文限 48 KB。")?;
    a.as_object_mut().unwrap().remove("host");
    if !session.is_empty() {
        let key = [
            host,
            session,
            a["project"].as_str().unwrap(),
            a["folder"].as_str().unwrap(),
            a["title"].as_str().unwrap(),
        ]
        .join("\0");
        a["series"] = json!(format!("{:x}", Sha256::digest(key)));
    }
    let a = &a;
    let (id, v) = record(host, a).ok_or("请提供标题和正文，正文限 48 KB。")?;
    let dir = directory(home, true)?.ok_or(ERR)?;
    let path = dir.join(format!("{id}.json"));
    if !path.exists() {
        if fs::read_dir(&dir)
            .map_err(|_| ERR)?
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .take(100)
            .count()
            >= 100
        {
            return Err("本机已有 100 项成果，请先在 Kude 中整理。".into());
        }
        let tmp = dir.join(uuid::Uuid::new_v4().to_string());
        let mut file = fs::File::create_new(&tmp).map_err(|_| ERR)?;
        let written = file.write_all(v.to_string().as_bytes());
        drop(file);
        if written.is_err() || fs::rename(&tmp, &path).is_err() {
            let _ = fs::remove_file(tmp);
            return Err(ERR.into());
        }
    }
    if let Some(key) = a.get("series") {
        for e in fs::read_dir(&dir).map_err(|_| ERR)?.flatten().take(150) {
            let other = e.path();
            if other == path || !other.extension().is_some_and(|x| x == "json") {
                continue;
            }
            if let Some(mut old) = safe_json(&other, 65536) {
                if old.get("series") != Some(key) || old["host"] != host {
                    continue;
                }
                old.as_object_mut().unwrap().remove("host");
                if record(host, &old).is_some_and(|(k, _)| other == dir.join(format!("{k}.json"))) {
                    let _ = fs::remove_file(other);
                }
            }
        }
    }
    Ok(
        json!({"savedLocally":true,"shared":false,"hint":"已暂存。请到 Kude 的「待整理成果」预览并决定是否共享。"}),
    )
}
#[allow(dead_code)]
pub fn desktop(home: &Path, d: &Value) -> Result<Value, String> {
    let mut items = Vec::new();
    if d["op"] == "preference" {
        let dir = directory(home, true)?.ok_or(ERR)?;
        let path = dir.join("manual");
        if let Some(flag) = d["manual"].as_bool() {
            if flag {
                store(&path, &json!(true))?;
            } else if path.exists() {
                fs::remove_file(&path).map_err(|_| ERR)?;
            }
        }
        return Ok(json!({"manual":path.is_file()}));
    }
    let Some(dir) = directory(home, false)? else {
        return Ok(json!({"items":[]}));
    };
    let op = d["op"].as_str().unwrap_or("");
    if let Some(id) = d["id"].as_str().filter(|v| hex_id(v, 32)) {
        return resolve_request(&dir, id, d);
    }
    if op == "lookups" {
        return Ok(json!({"items":pending(&dir,false)?}));
    }
    if op == "list" {
        items = pending(&dir, false)?;
    }
    if !matches!(op, "list" | "read" | "dismiss") {
        return Err(ERR.into());
    }
    for entry in fs::read_dir(&dir).map_err(|_| ERR)?.flatten().take(150) {
        let path = entry.path();
        let Ok(m) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !m.is_file() || m.file_attributes() & 0x400 != 0 || m.len() > 65536 {
            continue;
        }
        let Some(v) = fs::File::open(&path)
            .ok()
            .and_then(|f| serde_json::from_reader::<_, Value>(f.take(65537)).ok())
        else {
            continue;
        };
        let Some(host) = v["host"].as_str().map(str::to_owned) else {
            continue;
        };
        let mut args = v;
        args.as_object_mut().unwrap().remove("host");
        let Some((id, mut row)) = record(&host, &args) else {
            continue;
        };
        if path != dir.join(format!("{id}.json")) {
            continue;
        }
        if op != "list" {
            if d["id"] != id {
                continue;
            }
            if op == "dismiss" {
                fs::remove_file(path).map_err(|_| ERR)?;
                return Ok(json!({"ok":true}));
            }
            return Ok(row);
        }
        row.as_object_mut().unwrap().remove("content");
        row.as_object_mut().unwrap().remove("series");
        row["id"] = json!(id);
        row["at"] = json!(m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .unwrap_or_default()
            .as_millis());
        items.push(row)
    }
    if op != "list" {
        return Err("该成果已处理，请刷新列表。".into());
    }
    items.sort_by_key(|v| std::cmp::Reverse(v["at"].as_u64()));
    Ok(json!({"items":items}))
}

const CLOSED: &str = "查阅已结束或已过期，请按需重新申请。";
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn hex_id(id: &str, n: usize) -> bool {
    id.len() == n
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn safe_json(path: &Path, size: u64) -> Option<Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 || meta.len() > size {
        return None;
    }
    serde_json::from_reader(fs::File::open(path).ok()?.take(size + 1)).ok()
}
pub(crate) fn store(path: &Path, v: &Value) -> Result<(), String> {
    let tmp = path.with_file_name(uuid::Uuid::new_v4().to_string());
    let mut file = fs::File::create_new(&tmp).map_err(|_| ERR)?;
    let written = file.write_all(v.to_string().as_bytes());
    drop(file);
    if written.is_err() || fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(tmp);
        return Err(ERR.into());
    }
    Ok(())
}
fn line(v: &Value, n: usize) -> bool {
    v.as_str().is_some_and(|s| {
        s.encode_utf16().count() <= n
            && !s.chars().any(|c| {
                c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
    })
}
pub(crate) fn peek(dir: &Path, id: &str) -> Option<Value> {
    if !hex_id(id, 32) {
        return None;
    }
    let path = dir.join(format!("{id}.request"));
    let r = safe_json(&path, 327680)?;
    let at = r["at"].as_u64()?;
    if at > now() || now().saturating_sub(at) >= 600000 {
        let _ = fs::remove_file(path);
        return None;
    }
    (line(&r["query"], if r["question"].is_null() { 200 } else { 120 })
        && line(&r["host"], 40)
        && line(&r["project"], 100)
        && (r["version"].is_null() || (r["question"].is_null() && valid_version(&r["version"]))))
    .then_some(r)
}
fn valid_version(v: &Value) -> bool {
    v.as_u64()
        .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))
}
pub(crate) fn pending(dir: &Path, include_granted: bool) -> Result<Vec<Value>, String> {
    scan_requests(dir, include_granted, |_| true)
}
pub(crate) fn pending_checked(
    dir: &Path,
    valid: impl Fn(&Value) -> bool,
) -> Result<Vec<Value>, String> {
    scan_requests(dir, false, valid)
}
fn scan_requests(
    dir: &Path,
    include_granted: bool,
    valid: impl Fn(&Value) -> bool,
) -> Result<Vec<Value>, String> {
    let mut items = vec![];
    for entry in fs::read_dir(dir).map_err(|_| ERR)?.flatten().take(250) {
        let filename = entry.file_name();
        let Some(id) = filename.to_str().and_then(|s| s.strip_suffix(".request")) else {
            continue;
        };
        let Some(mut r) = peek(dir, id) else { continue };
        if !r["readerScopes"].is_null() && !valid(&r) {
            r["readerScopes"] = Value::Null;
            r["result"] = json!({"status":"unavailable","hint":"资料访问权限已变化，请重新请求。"});
            store(&entry.path(), &r)?;
            continue;
        }
        if include_granted
            || (r["snapshot"].is_null() && r["result"].is_null() && r["sent"].is_null())
        {
            items.push(json!({"kind":"lookup","title":r["query"],"version":r["version"],"project":r["project"],"id":id,"host":r["host"],"at":r["at"],"purpose":r["purpose"],"question":r["question"]}));
        }
    }
    Ok(items)
}
fn resolve_request(dir: &Path, id: &str, d: &Value) -> Result<Value, String> {
    let mut r = peek(dir, id).ok_or(CLOSED)?;
    if !r["snapshot"].is_null() || !r["result"].is_null() || !r["sent"].is_null() {
        return Err(CLOSED.into());
    }
    let path = dir.join(format!("{id}.request"));
    if d["op"] == "dismiss" {
        fs::remove_file(path).map_err(|_| ERR)?;
    } else if d["op"] == "grant" && r["question"].is_null() {
        let s = &d["snapshot"];
        if !line(&s["project"], 100)
            || !line(&s["path"], 200)
            || s["version"].as_u64().unwrap_or(0) == 0
            || (!r["version"].is_null()
                && (r["version"] != s["version"]
                    || r["query"].as_str().unwrap_or("").trim()
                        != s["path"].as_str().unwrap_or("")))
            || !s["content"]
                .as_str()
                .is_some_and(|v| v.len() <= 49152 && !v.trim().is_empty())
        {
            return Err("请重新选择文档".into());
        }
        r["snapshot"] = json!({"project":s["project"],"path":s["path"],"version":s["version"],"content":s["content"]});
        store(&path, &r)?;
    } else {
        return Err(ERR.into());
    }
    Ok(json!({"ok":true}))
}
#[allow(dead_code)]
pub fn manual(home: &Path) -> bool {
    directory(home, false)
        .ok()
        .flatten()
        .is_some_and(|d| d.join("manual").is_file())
}
#[allow(dead_code)]
pub fn access(home: &Path, host: &str, session: &str, a: &Value) -> Result<Value, String> {
    let fields = a.as_object().ok_or(ERR)?;
    if session.is_empty()
        || fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "query" | "project" | "requestId" | "purpose" | "question" | "version"
            )
        })
    {
        return Err(ERR.into());
    }
    let dir = directory(home, true)?.ok_or(ERR)?;
    let owner = format!("{:x}", Sha256::digest(format!("{host}\0{session}")));
    let waiting = |id: &str| json!({"requestId":id,"status":"pending","hint":"请本人在 Kude 的「资料请求」中选一份资料，10 分钟内有效。本人回来后用 requestId 取一次，无需向本人展示编号。不要轮询。"});
    if let Some(v) = a.get("requestId") {
        let id = v.as_str().ok_or(CLOSED)?;
        let r = peek(&dir, id).ok_or(CLOSED)?;
        if fields.len() != 1 || r["owner"] != owner || r["host"] != host {
            return Err(CLOSED.into());
        }
        if !r["result"].is_null() {
            fs::remove_file(dir.join(format!("{id}.request"))).map_err(|_| CLOSED)?;
            return Ok(r["result"].clone());
        }
        if !r["question"].is_null() {
            return Ok(
                json!({"requestId":id,"status":"pending","hint":if r["sent"].is_null() {"请本人在 Kude 核对发言范围和正文。没有确认不会发送。"}else{"问题已发出。稍后用 requestId 获取指定对象的首条直接回复，不要重复发送或轮询。"}}),
            );
        }
        if r["snapshot"].is_null() {
            return Ok(waiting(id));
        }
        fs::remove_file(dir.join(format!("{id}.request"))).map_err(|_| CLOSED)?;
        return Ok(
            json!({"document":r["snapshot"],"scope":"single_snapshot","hint":"仅本次选中的版本。修订时用 offer_material，保留项目、目录、标题和 base 版本。"}),
        );
    }
    let project = a.get("project").cloned().unwrap_or(json!(""));
    if a.get("version")
        .is_some_and(|v| !valid_version(v) || a.get("question").is_some())
    {
        return Err("请指定有效的文档版本".into());
    }
    if a.get("question").is_some()
        && (!line(&a["question"], 800) || a["question"].as_str().unwrap_or("").trim().is_empty())
    {
        return Err("请提供要发送的单行问题，最多 800 字。".into());
    }
    if !line(&project, 100)
        || !line(
            &a["query"],
            if a.get("question").is_some() {
                120
            } else {
                200
            },
        )
        || a["query"].as_str().unwrap_or_default().trim().is_empty()
    {
        return Err("请简述需要查阅什么".into());
    }
    let purpose = a.get("purpose").cloned().unwrap_or(json!(""));
    if !line(&purpose, 120) {
        return Err(ERR.into());
    }
    let requests = pending(&dir, true)?;
    for r in &requests {
        let id = r["id"].as_str().unwrap();
        if r["title"] == a["query"]
            && r["version"] == a["version"]
            && r["question"] == a["question"]
            && r["project"] == project
            && peek(&dir, id).is_some_and(|x| x["owner"] == owner)
        {
            return access(home, host, session, &json!({"requestId":id}));
        }
    }
    if requests.len() >= 20 {
        return Err("请先在 Kude 处理待查阅的请求。".into());
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    store(
        &dir.join(format!("{id}.request")),
        &json!({"host":host,"owner":owner,"project":project,"purpose":purpose,"query":a["query"],"version":a["version"],"question":a["question"],"at":now()}),
    )?;
    if a.get("question").is_some() {
        return Ok(
            json!({"requestId":id,"status":"pending","hint":"请本人在 Kude 核对发言范围和正文。没有确认不会发送。"}),
        );
    }
    Ok(waiting(&id))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_document_one_session_once() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let home = &root;
        let ask = json!({"query":"验收说明","project":"桌面端"});
        let r = access(home, "codex", "1", &ask).unwrap();
        assert_eq!(access(home, "codex", "1", &ask).unwrap(), r);
        let id = &r["requestId"];
        let read = json!({"requestId":id});
        let snap = json!({"project":"桌面端","path":"验收","content":"确认版本","version":3,"other":"private"});
        let grant = json!({"op":"grant","id":id,"snapshot":snap});
        desktop(home, &grant).unwrap();
        assert!(desktop(home, &grant).is_err());
        assert!(access(home, "codex", "2", &read).is_err());
        assert!(access(home, "claude", "1", &read).is_err());
        let d = access(home, "codex", "1", &read).unwrap();
        assert_eq!(d["document"]["content"], "确认版本");
        assert!(d["document"].get("other").is_none());
        assert!(access(home, "codex", "1", &read).is_err());
        let list = || desktop(home, &json!({"op":"list"})).unwrap()["items"].clone();
        assert_eq!(list(), json!([]));
        for (sid, body) in [("1", "第一版"), ("1", "第二版"), ("2", "另一会话")] {
            stage(
                home,
                "claude",
                sid,
                &json!({"title":"约定","content":body,"base":3}),
            )
            .unwrap();
        }
        assert_eq!(list().as_array().unwrap().len(), 2);
        desktop(home, &json!({"op":"preference","manual":true})).unwrap();
        assert!(manual(home));
        let r = access(home, "claude", "2", &ask).unwrap();
        let id = &r["requestId"];
        desktop(home, &json!({"op":"dismiss","id":id})).unwrap();
        assert!(access(home, "claude", "2", &json!({"requestId":id})).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
