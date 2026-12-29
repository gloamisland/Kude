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
