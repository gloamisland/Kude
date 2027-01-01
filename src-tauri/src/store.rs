//! SQLite operations owned by the desktop gateway. The standalone browser
//! client reads the same schema so both applications open the same profile.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;
pub(crate) fn open(home: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(home.join("workspace.sqlite"))?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    Ok(db)
}
pub fn initialize(home: &Path) -> Result<Value, String> {
    open(home)
        .and_then(|db| db.execute_batch(include_str!("../../gateway/schema.sql")))
        .map(|_| json!(true))
        .map_err(|_| "无法初始化项目数据库，请检查数据目录权限与磁盘空间".into())
}

// A migrated installation can retain both the old sealed envelope and a
// Windows copy. Never pass the legacy envelope to the Windows decoder.
pub fn windows_copy(value: &Value) -> Option<&str> {
    value["dpapi"]
        .as_str()
        .or_else(|| value["sealed"].as_str())
        .filter(|v| v.starts_with("dpapi:"))
}

// Startup is a single private request regardless of the number of sessions.
// The worker still needs the original envelopes for subsequent project saves.
pub fn restore(home: &Path, legacy: &Path) -> Result<Value, String> {
    const INVALID: &str = "无法读取本机项目数据";
    let db = open(home).map_err(|_| INVALID)?;
    let mut projects = Vec::new();
    let mut protected = Vec::new();
    for sql in [
        "SELECT credential FROM pending_hosts",
        "SELECT credential FROM pending_enrollments",
    ] {
        let mut stmt = db.prepare(sql).map_err(|_| INVALID)?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|_| INVALID)?;
        for row in rows {
            let value: Value =
                serde_json::from_str(&row.map_err(|_| INVALID)?).map_err(|_| INVALID)?;
            if windows_copy(&value).is_none() {
                return Ok(json!({"needsMigration":true}));
            }
        }
    }
    let mut stmt = db
        .prepare("SELECT data FROM projects ORDER BY rowid")
        .map_err(|_| INVALID)?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|_| INVALID)?;
    for row in rows {
        let mut p: Value = serde_json::from_str(&row.map_err(|_| INVALID)?).map_err(|_| INVALID)?;
        let mut unlock = |slot: &mut Value| -> Result<bool, String> {
            if slot.is_null() || slot == "" {
                return Ok(true);
            }
            let Some(sealed) = windows_copy(slot) else {
                return Ok(false);
            };
            let Ok(plain) = crate::vault::open(sealed, legacy) else {
                return Err("CREDENTIAL_UNAVAILABLE".into());
            };
            let old = std::mem::replace(slot, Value::String(plain));
            protected.push(json!([slot, old]));
            Ok(true)
        };
        if let Some(token) = p.pointer_mut("/credentials/token") {
            if !unlock(token)? {
                return Ok(json!({"needsMigration":true}));
            }
        }
        for agent in p["agents"].as_array_mut().ok_or(INVALID)? {
            if let Some(key) = agent.get_mut("key") {
                if !unlock(key)? {
                    return Ok(json!({"needsMigration":true}));
                }
            }
        }
        projects.push(p);
    }
    Ok(json!({"projects":projects,"protected":protected}))
}

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn create(home: &Path, params: &Value) -> Result<Value, String> {
    let field = |key: &str| {
        params[key]
            .as_str()
            .filter(|s| {
                !s.is_empty() && s.encode_utf16().count() <= 128 && !s.chars().any(char::is_control)
            })
            .ok_or("请核对项目名称和成员名称")
    };
    let mut project = json!({"id":id(),"name":field("name")?,"owner":field("owner")?,"humanId":id(),"demo":false,
 "spaces":[{"id":id(),"name":"综合讨论","description":"","refs":[]}],
 "agents":[],"peers":[],"credentials":null});
    let err = |_: rusqlite::Error| "无法保存项目，请检查数据目录和磁盘空间";
    let mut db = open(home).map_err(err)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if let Some(receipt) = params.get("receipt") {
        let digest = |name: &str| {
            receipt[name]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("项目请求编号无效")
        };
        let (key, input) = (digest("key")?, digest("input")?);
        let prior=tx.query_row("SELECT id,json_extract(data,'$.registration.input') FROM projects WHERE json_extract(data,'$.registration.key')=?",[key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional().map_err(err)?;
        if let Some((id, saved)) = prior {
            if saved != input {
                return Err("项目请求内容已变化，请重新核对".into());
            }
            return Ok(json!({"id":id,"replayed":true}));
        }
        project["registration"] = json!({"key":key,"input":input});
    }
    tx.execute(
        "INSERT INTO projects(id,data) VALUES (?,?)",
        rusqlite::params![project["id"].as_str().unwrap(), project.to_string()],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(project)
}

#[test]
fn durable_registration_is_idempotent() {
    let home = std::env::temp_dir().join(id());
    std::fs::create_dir(&home).unwrap();
    initialize(&home).unwrap();
    let mut p = json!({"name":"项目","owner":"成员","receipt":{"key":"a".repeat(64),"input":"b".repeat(64)}});
    let project = create(&home, &p).unwrap();
    initialize(&home).unwrap();
    assert_eq!(
        create(&home, &p).unwrap(),
        json!({"id":project["id"],"replayed":true})
    );
    p["receipt"]["input"] = json!("c".repeat(64));
    assert!(create(&home, &p).is_err());
    assert_eq!(
        open(&home)
            .unwrap()
            .query_row("select count(*) from projects", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    std::fs::remove_dir_all(home).unwrap();
}

#[cfg(all(test, windows))]
#[test]
fn restore_mixed_credentials() {
    let home = std::env::temp_dir().join(id());
    std::fs::create_dir(&home).unwrap();
    initialize(&home).unwrap();
    let a = crate::vault::seal("member").unwrap();
    let b = crate::vault::seal("agent").unwrap();
    let old = json!({"sealed":"b2xk","dpapi":a});
    let p = json!({"id":"one","credentials":{"token":old},"agents":[{"key":{"sealed":b}},{"id":"other"}]});
    let db = open(&home).unwrap();
    db.execute("INSERT INTO projects VALUES ('one',?)", [p.to_string()])
        .unwrap();
    let state = restore(&home, &home).unwrap();
    assert_eq!(state["projects"][0]["credentials"]["token"], "member");
    assert_eq!(state["projects"][0]["agents"][0]["key"], "agent");
    assert_eq!(state["protected"][0][1], old);
    db.execute(
        "INSERT INTO pending_hosts VALUES ('one','url',?)",
        [json!("plaintext").to_string()],
    )
    .unwrap();
    assert_eq!(
        restore(&home, &home).unwrap(),
        json!({"needsMigration":true})
    );
    db.execute("DELETE FROM pending_hosts", []).unwrap();
    db.execute(
        "UPDATE projects SET data=json_set(data,'$.credentials.token.dpapi','dpapi:ZmFrZQ==')",
        [],
    )
    .unwrap();
    assert_eq!(restore(&home, &home).unwrap_err(), "CREDENTIAL_UNAVAILABLE");
    drop(db);
    std::fs::remove_dir_all(home).unwrap();
}

// Device preferences never cross the project relay or the host tool API.
// Reading the current value and applying the patch share a writer lock.
const PREF_ERR: &str = "无法读取或保存本机设置";
fn ui(db: &Connection, scope: &str) -> Result<Value, String> {
    let data: Option<String> = db
        .query_row(
            "SELECT data FROM ui_preferences WHERE scope=?",
            [scope],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| PREF_ERR)?;
    match data {
        Some(data) => serde_json::from_str::<Value>(&data)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| PREF_ERR.into()),
        None => Ok(json!({})),
    }
}
pub fn settings(db: &Connection, project: Option<&str>) -> Result<Value, String> {
    let pins = match project {
        Some(id) => ui(db, &format!("spaces:{id}"))?
            .get("pins")
            .filter(|x| x.is_array())
            .cloned()
            .unwrap_or(json!([])),
        None => json!([]),
    };
    let stars = match project {
        Some(id) => ui(db, &format!("library:{id}"))?,
        None => json!({}),
    };
    Ok(json!({"appearance":ui(db,"device")?,"pins":pins,"stars":stars}))
}
pub fn preferences(home: &Path, p: &Value) -> Result<Value, String> {
    let mut db = open(home).map_err(|_| PREF_ERR)?;
    if p["kind"] == "read" {
        return settings(&db, p["projectId"].as_str());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| PREF_ERR)?;
    let (scope, next) = match p["kind"].as_str() {
        Some("appearance") => {
            let key = p["key"].as_str().ok_or(PREF_ERR)?;
            let value = &p["value"];
            let valid = match key {
                "theme" => matches!(value.as_str(), Some("light" | "dark" | "system")),
                "compactNav" | "landscape" | "showAgents" | "inspector" | "ctrlEnterSends" => {
                    value.is_boolean()
                }
                "navWidth" => matches!(value.as_u64(), Some(196..=340)),
                "infoWidth" => matches!(value.as_u64(), Some(260..=560)),
                _ => false,
            };
            if !valid {
                return Err("无效的外观选项".into());
            }
            let mut next = ui(&tx, "device")?;
            next[key] = value.clone();
            ("device".to_string(), next)
        }
        Some("starDocument") => {
            let pid = p["projectId"].as_str().ok_or(PREF_ERR)?;
            let path = p["path"]
                .as_str()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 1024)
                .ok_or(PREF_ERR)?;
            let add = p["starred"].as_bool().ok_or(PREF_ERR)?;
            let key = if p["team"].as_bool().ok_or(PREF_ERR)? {
                "team"
            } else {
                "local"
            };
            let scope = format!("library:{pid}");
            let mut next = ui(&tx, &scope)?;
            let mut paths = next[key].as_array().cloned().unwrap_or_default();
            paths.retain(|v| v != path);
            if add {
                if paths.len() >= 200 {
                    return Err("最多可收藏 200 份资料".into());
                }
                paths.insert(0, json!(path));
            }
            next[key] = Value::Array(paths);
            (scope, next)
        }
        Some("pinSpace") => {
            let pid = p["projectId"].as_str().ok_or(PREF_ERR)?;
            let space = p["spaceId"].as_str().ok_or(PREF_ERR)?;
            let pinned = p["pinned"].as_bool().ok_or(PREF_ERR)?;
            let scope = format!("spaces:{pid}");
            let mut next = ui(&tx, &scope)?;
            let mut pins = next["pins"].as_array().cloned().unwrap_or_default();
            let mut stmt=tx.prepare("SELECT json_extract(s.value,'$.id') FROM projects p,json_each(p.data,'$.spaces') s WHERE p.id=?").map_err(|_|PREF_ERR)?;
            let ids = stmt
                .query_map([pid], |row| row.get::<_, String>(0))
                .map_err(|_| PREF_ERR)?
                .collect::<Result<std::collections::HashSet<_>, _>>()
                .map_err(|_| PREF_ERR)?;
            if !ids.contains(space) {
                return Err("无效的空间".into());
            }
            let mut seen = std::collections::HashSet::new();
            pins.retain(|v| {
                v.as_str().is_some_and(|id| {
                    ids.contains(id) && (pinned || id != space) && seen.insert(id.to_owned())
                })
            });
            if pinned && !seen.contains(space) {
                pins.push(json!(space));
            }
            next["pins"] = Value::Array(pins);
            (scope, next)
        }
        _ => return Err(PREF_ERR.into()),
    };
    tx.execute("INSERT INTO ui_preferences(scope,data) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data",rusqlite::params![scope,next.to_string()]).map_err(|_|PREF_ERR)?;
    tx.commit().map_err(|_| PREF_ERR)?;
    Ok(next)
}
