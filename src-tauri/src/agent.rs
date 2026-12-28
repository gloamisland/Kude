//! Read-only discovery for local desktop hosts. The worker can filter by
//! session id, never choose a filesystem path or submit arbitrary SQL.
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    time::Duration,
};

fn folder(var: &str, default: &str) -> Option<PathBuf> {
    let root = std::env::var_os(var)
        .filter(|x| !x.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|p| p.join(default)))?;
    if !root.is_absolute()
        || !matches!(root.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return None;
    }
    Some(root)
}
fn plain(path: &Path, dir: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|s| {
        s.file_attributes() & 0x400 == 0 && if dir { s.is_dir() } else { s.is_file() }
    })
}
fn active(file: &Path) -> bool {
    if !plain(file, false) {
        return false;
    }
    let Ok(mut f) = fs::File::open(file) else {
        return false;
    };
    if !f.metadata().is_ok_and(|s| s.len() == 0) {
        return false;
    }
    // ERROR_LOCK_VIOLATION, never mistake a stale file or denied open for a writer.
    f.read(&mut [0u8; 1])
        .is_err_and(|e| e.raw_os_error() == Some(33))
}
fn valid(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}
fn scan(home: &Path, filter: &Value) -> Result<Value, String> {
    let dir = home.join("thread-writer-locks");
    if !plain(&dir, true) {
        return Ok(json!([]));
    }
    let mut ids = Vec::new();
    if let Some(selected) = filter.as_array() {
        for id in selected
            .iter()
            .filter_map(Value::as_str)
            .filter(|v| valid(v))
        {
            if active(&dir.join(format!("{id}.lock"))) {
                ids.push(id.to_string())
            }
        }
    } else if filter.is_null() {
        for file in fs::read_dir(dir).map_err(|_| "无法读取会话目录")?.flatten() {
            let name = file.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|v| v.strip_suffix(".lock"))
                .filter(|v| valid(v))
            {
                if active(&file.path()) {
                    ids.push(id.to_string())
                }
            }
        }
    } else {
        return Err("会话筛选无效".into());
    }
    if ids.is_empty() {
        return Ok(json!([]));
    }
    let path = home.join("state_5.sqlite");
    if !plain(&path, false) {
        return Ok(json!([]));
    }
    read_index(&path, &ids).map_err(|_| "无法读取 Codex 会话索引".into())
}
fn read_index(path: &Path, ids: &[String]) -> rusqlite::Result<Value> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(75))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")?;
    let cols = db
        .prepare("PRAGMA table_info(threads)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<std::collections::HashSet<_>, _>>()?;
    let name = if cols.contains("name") {
        "substr(name,1,128)"
    } else {
        "''"
    };
    let seconds = if cols.contains("updated_at") {
        "updated_at*1000"
    } else {
        "0"
    };
    let time = if cols.contains("updated_at_ms") {
        format!("coalesce(updated_at_ms,{seconds})")
    } else {
        seconds.to_owned()
    };
    let root = if cols.contains("attached_thread_parent_id") {
        "AND attached_thread_parent_id IS NULL"
    } else {
        ""
    };
    let query=format!("SELECT id,{name},substr(cwd,1,2048),{time} AS stamp FROM threads
        WHERE id IN (SELECT value FROM json_each(?1)) AND +archived=0 AND +source IN ('cli','vscode','appServer') {root} ORDER BY stamp DESC LIMIT 128");
    let mut stmt = db.prepare(&query)?;
    let rows=stmt.query_map([json!(ids).to_string()],|row|{
        let id:String=row.get(0)?;
        let clean=|i|row.get::<_,String>(i).unwrap_or_default().chars().map(|c|if c.is_control()||matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'){' '}else{c}).collect::<String>().trim().to_owned();
        let title=clean(1);
        let cwd=clean(2);
        let cwd=cwd.strip_prefix(r"\\?\").unwrap_or(&cwd);
        let stamp=row.get::<_,i64>(3).unwrap_or(0);
        Ok(json!({"id":id,"title":if title.is_empty(){format!("Codex · {}",id.chars().skip(28).collect::<String>())}else{title},"cwd":cwd,"updatedAt":stamp}))
    })?.collect::<Result<Vec<_>,_>>()?;
    Ok(Value::Array(rows))
}
pub fn discover(params: &Value) -> Result<Value, String> {
    match params["driver"].as_str() {
        Some("codex") => match folder("CODEX_HOME", ".codex") {
            Some(home) => scan(&home, &params["ids"]),
            None => Ok(json!([])),
        },
        _ => Err("没有对应的本机驱动".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_index_never_exposes_prompts_or_inactive_sessions() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("state_5.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,cwd TEXT,name TEXT,title TEXT,updated_at INTEGER,archived INTEGER,attached_thread_parent_id TEXT)").unwrap();
        let mut ids = Vec::new();
        for (i, source) in ["cli", "vscode", "appServer", "batch", "cli"]
            .iter()
            .enumerate()
        {
            let id = uuid::Uuid::new_v4().to_string();
            db.execute(
                "INSERT INTO threads VALUES(?,?,'cwd','hello','PRIVATE',5,?,?)",
                rusqlite::params![id, source, i == 1, (i == 2).then_some("parent")],
            )
            .unwrap();
            if i != 4 {
                ids.push(id)
            }
        }
        let result = read_index(&path, &ids).unwrap();
        assert_eq!(
            result,
            json!([{"id":ids[0],"title":"hello","cwd":"cwd","updatedAt":5000}])
        );
        let locks = dir.join("thread-writer-locks");
        fs::create_dir(&locks).unwrap();
        fs::write(locks.join(format!("{}.lock", ids[0])), []).unwrap();
        assert_eq!(scan(&dir, &Value::Null).unwrap(), json!([]));
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }
}

pub fn proof(key: &str, id: &str) -> String {
    use hmac::{Hmac, Mac};
    let mut mac =
        Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts any key length");
    mac.update(id.as_bytes());
    format!("{:x}", mac.finalize().into_bytes())
}
