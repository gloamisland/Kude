//! Persist a protected recovery receipt before any irreversible relay request.
use crate::vault;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

fn fresh() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|_| "无法生成项目凭据")?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}
fn load(data: &str, legacy: &Path) -> Result<String, String> {
    let value: Value = serde_json::from_str(data).map_err(|_| "项目凭据无效")?;
    if let Some(s) = value.as_str() {
        return Ok(s.to_owned());
    }
    let sealed = value["sealed"]
        .as_str()
        .or_else(|| value["dpapi"].as_str())
        .ok_or("项目凭据无效")?;
    vault::open(sealed, legacy)
}
pub fn prepare(home: &Path, legacy: &Path, p: &Value) -> Result<Value, String> {
    let error = |_: rusqlite::Error| "无法保存项目连接凭据，请检查本机数据目录".to_string();
    let mut db = crate::store::open(home).map_err(error)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(error)?;
    let field = |key: &str| {
        p[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("缺少连接参数")
    };
    let out = match field("kind")? {
        "host" => {
            let project = field("project")?;
            let url = field("url")?;
            let prior: Option<String> = tx
                .query_row(
                    "SELECT credential FROM pending_hosts WHERE project=? AND url=?",
                    params![project, url],
                    |r| r.get(0),
                )
                .optional()
                .map_err(error)?;
            let token = match &prior {
                Some(row) => load(row, legacy)?,
                None => fresh()?,
            };
            let protected = json!({"sealed":vault::seal(&token)?});
            tx.execute(
                "INSERT OR REPLACE INTO pending_hosts VALUES(?,?,?)",
                params![project, url, protected.to_string()],
            )
            .map_err(error)?;
            json!({"token":token,"protected":protected,"resuming":prior.is_some()})
        }
        "lookup" | "join" => {
            let key = field("fingerprint")?;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "本机时间异常")?
                .as_millis() as i64;
            tx.execute("DELETE FROM pending_enrollments WHERE expires<=?", [now])
                .map_err(error)?;
            let prior: Option<(String, String)> = tx
                .query_row(
                    "SELECT project,credential FROM pending_enrollments WHERE fingerprint=?",
                    [key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(error)?;
            if p["kind"] == "lookup" {
                match prior {
                    Some((project, row)) => {
                        json!({"projectId":project,"memberToken":load(&row,legacy)?})
                    }
                    None => Value::Null,
                }
            } else {
                let project = field("project")?;
                let token = match prior {
                    Some((saved, row)) if saved == project => load(&row, legacy)?,
                    _ => fresh()?,
                };
                let sealed = json!({"sealed":vault::seal(&token)?});
                tx.execute(
                    "INSERT OR REPLACE INTO pending_enrollments VALUES(?,?,?,?)",
                    params![key, project, sealed.to_string(), now + 86400000],
                )
                .map_err(error)?;
                json!({"memberToken":token})
            }
        }
        _ => return Err("无效的项目连接操作".into()),
    };
    tx.commit().map_err(error)?;
    Ok(out)
}

#[test]
fn protected_retry_survives_reopen_and_expires() {
    let home = std::env::temp_dir().join(format!("kude-resume-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    crate::store::initialize(&home).unwrap();
    let run = |p: Value| prepare(&home, &home, &p).unwrap();
    let host = json!({"kind":"host","project":"abc","url":"https://example.org"});
    let first = run(host.clone());
    let retry = run(host);
    assert_eq!(first["resuming"], false);
    assert_eq!(retry["resuming"], true);
    assert_eq!(first["token"], retry["token"]);
    let join = json!({"kind":"join","project":"abc","fingerprint":"key"});
    let lookup = json!({"kind":"lookup","fingerprint":"key"});
    let saved = run(join.clone());
    assert_eq!(saved["memberToken"], run(lookup.clone())["memberToken"]);
    {
        let db = crate::store::open(&home).unwrap();
        for (table, token) in [
            ("pending_hosts", &first["token"]),
            ("pending_enrollments", &saved["memberToken"]),
        ] {
            let row: String = db
                .query_row(&format!("SELECT credential FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert!(!row.contains(token.as_str().unwrap()));
        }
        db.execute("UPDATE pending_enrollments SET expires=0", [])
            .unwrap();
    }
    assert!(run(lookup).is_null());
    assert_ne!(saved["memberToken"], run(join)["memberToken"]);
    std::fs::remove_dir_all(home).unwrap();
}
