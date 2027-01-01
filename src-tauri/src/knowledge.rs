//! Project knowledge lives in a separate SQLite database and one bare Git
//! mirror per source. The desktop and standalone server share the disk format.
mod changes;
mod discovery;
pub(crate) use discovery::library_context;
mod discussions;
pub use discussions::brief;
mod git;
mod proposals;
mod questions;
mod scheduler;
pub use scheduler::{busy, migrate_reads};
#[cfg(test)]
mod tests;
pub use git::file_path;
use git::*;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
type Result<T> = std::result::Result<T, String>;
const DB_ERROR: &str = "无法读取或保存本机项目资料，请检查数据目录和磁盘空间";
const DENIED: &str = "接入权限已变化";
const SNAPSHOT_CHANGED: &str = "项目资料快照已变化，请重新获取简报并核对来源和版本";
const STALE: &str = "发布分支已有新提交，请根据最新版本重新提议并审核";
const SAFE_MAX: u64 = 9007199254740991;
trait Stored<T> {
    fn stored(self) -> Result<T>;
}
impl<T> Stored<T> for rusqlite::Result<T> {
    fn stored(self) -> Result<T> {
        self.map_err(|_| DB_ERROR.into())
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn field(v: &Value, max: usize, optional: bool) -> Result<&str> {
    let s = v
        .as_str()
        .map(str::trim)
        .filter(|s| s.encode_utf16().count() <= max && !s.contains('\0'))
        .ok_or_else(|| format!("内容格式不正确或超过 {max} 个字符"))?;
    if s.is_empty() && !optional {
        return Err("请填写必要信息".into());
    }
    Ok(s)
}
fn offset(v: Option<&Value>, error: &str) -> Result<usize> {
    match v {
        None => Ok(0),
        Some(v) => v
            .as_u64()
            .filter(|n| *n <= SAFE_MAX)
            .and_then(|n| n.try_into().ok())
            .ok_or_else(|| error.into()),
    }
}

fn rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>> {
    use rusqlite::types::ValueRef;
    let mut stmt = db.prepare(sql).stored()?;
    let names = stmt
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut cursor = stmt.query(args).stored()?;
    let mut values = Vec::new();
    while let Some(row) = cursor.next().stored()? {
        let mut value = json!({});
        for (i, k) in names.iter().enumerate() {
            value[k] = match row.get_ref(i).stored()? {
                ValueRef::Integer(n) => json!(n),
                ValueRef::Text(t) => {
                    Value::String(std::str::from_utf8(t).map_err(|_| DB_ERROR)?.into())
                }
                ValueRef::Null => Value::Null,
                _ => return Err(DB_ERROR.into()),
            };
        }
        values.push(value);
    }
    Ok(values)
}

const SCHEMA: &str = r#"
BEGIN;
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, remote TEXT NOT NULL, branch TEXT NOT NULL,
  head TEXT NOT NULL, lastSync INTEGER NOT NULL, active INTEGER NOT NULL,
  UNIQUE(remote, branch)
);
CREATE TABLE IF NOT EXISTS snapshots (
  source TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (source, version)
);
CREATE TABLE IF NOT EXISTS failed_sync (source TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS sync_history (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, base TEXT, head TEXT NOT NULL,
  at INTEGER NOT NULL, summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_sync ON sync_history(source, id DESC);
INSERT INTO sync_history(source,base,head,at,summary)
 SELECT id,NULL,head,lastSync,'' FROM sources
 WHERE NOT EXISTS (SELECT 1 FROM sync_history WHERE source=sources.id);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL,
  author TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL,
  base TEXT NOT NULL, revision TEXT NOT NULL, object TEXT NOT NULL,
  branch TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS current_proposals ON proposals(source, status, path);
CREATE TABLE IF NOT EXISTS proposal_targets (
  proposal TEXT PRIMARY KEY, remote TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposal_questions (
  proposal TEXT PRIMARY KEY, question TEXT NOT NULL, stamp TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposal_revisions (
  earlier TEXT PRIMARY KEY, later TEXT NOT NULL UNIQUE
);
COMMIT;
"#;

#[derive(Clone, Default)]
struct Source {
    id: String,
    remote: String,
    branch: String,
    head: String,
    last_sync: i64,
}
impl Source {
    fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get("id")?,
            remote: r.get("remote")?,
            branch: r.get("branch")?,
            head: r.get("head")?,
            last_sync: r.get("lastSync")?,
        })
    }
    fn validate(&self) -> Result<()> {
        if uuid::Uuid::parse_str(&self.id).is_err() || !valid_sha(&self.head) {
            return Err(DB_ERROR.into());
        }
        branch_name(&self.branch)
    }
}

#[derive(Default)]
struct Cache {
    source: Source,
    snapshot: String,
    history_count: usize,
    error: String,
    reads_version: u64,
    tree: Option<Arc<Files>>,
    search: SearchCache,
    reads: HashMap<String, Option<String>>,
    order: VecDeque<String>,
}
impl Cache {
    fn remember(&mut self, key: String, object: Option<String>) {
        if !self.reads.contains_key(&key) {
            if self.order.len() >= 4096 {
                if let Some(old) = self.order.pop_front() {
                    self.reads.remove(&old);
                }
            }
            self.order.push_back(key.clone());
        }
        self.reads.insert(key, object);
    }
    fn status(&self) -> Value {
        let s = &self.source;
        let configured = !s.head.is_empty();
        json!({"configured":configured,"sourceId":s.id,"remote":s.remote,"branch":s.branch,"head":s.head,"lastSync":s.last_sync,
        "snapshotId":configured.then_some(&self.snapshot),"busy":false,"onlyLocalScans":false,"syncing":false,"error":self.error,
        "historyCount":self.history_count,"readsVersion":self.reads_version})
    }
}

// Reads of the status and proposal list never queue behind remote Git I/O.
// All state transitions for a project share one lock, including approvals.
#[derive(Default)]
struct View {
    status: Value,
    proposals: Value,
    pending: usize,
    scans: usize,
    refreshing: bool,
    syncs: u64,
    last_sync_error: Option<String>,
}
impl View {
    fn status(&self) -> Value {
        let mut s = self.status.clone();
        s["busy"] = json!(self.pending != 0);
        s["onlyLocalScans"] = json!(self.pending != 0 && self.scans == self.pending);
        s["syncing"] = json!(self.refreshing);
        s
    }
}
#[derive(Default)]
struct Slot {
    cache: Mutex<Cache>,
    view: Mutex<View>,
}
static PROJECTS: LazyLock<Mutex<HashMap<PathBuf, Arc<Slot>>>> = LazyLock::new(Default::default);

struct Knowledge<'a> {
    home: &'a Path,
    root: &'a Path,
    project: &'a Value,
    db: Connection,
    cache: &'a mut Cache,
    view: &'a Mutex<View>,
}

pub fn call(home: &Path, project: &Value, action: &str, d: &Value) -> Result<Value> {
    let pid = string(&project["id"]);
    file_path(pid)?;
    if pid.contains('/') {
        return Err(DB_ERROR.into());
    }
    // These depend only on message delivery and roster grants. A fetch on
    // the same project must not block discussion reads or sending an ask.
    match action {
        "checkRecipient" => return discovery::check_recipient(project, d),
        "read_question" | "read_update" => {
            return discussions::read(home, project, d, action == "read_question")
        }
        _ => {}
    }
    let root = home.join("knowledge").join(pid);
    let slot = PROJECTS
        .lock()
        .map_err(|_| DB_ERROR)?
        .entry(root.clone())
        .or_default()
        .clone();
    let scan = matches!(
        action,
        "gitList"
            | "gitRead"
            | "gitActivity"
            | "gitChanges"
            | "gitDiff"
            | "gitReferences"
            | "checkUpdates"
            | "handoff"
            | "references"
            | "publishedSources"
            | "publishedLinks"
            | "handoffKnowledge"
            | "search_files"
            | "read_file"
            | "find_context"
    );
    let (generation, queued_snapshot) = {
        let mut view = slot.view.lock().map_err(|_| DB_ERROR)?;
        if !view.status.is_null() {
            match action {
                "status" => return Ok(view.status()),
                "proposals" => return Ok(view.proposals.clone()),
                "handoffKnowledge" if view.pending > view.scans => {
                    return discovery::handoff(project, d, &view.status(), None)
                }
                "find_context" if view.pending > 0 => {
                    let status = view.status();
                    drop(view);
                    return discovery::find(home, project, d, &status, None);
                }
                _ => {}
            }
        }
        view.pending += 1;
        if scan {
            view.scans += 1
        }
        // Bind implicit agent requests to the snapshot at enqueue time, even
        // if another source points to exactly the same Git commit.
        let pin = matches!(action, "search_files" | "read_file" | "propose_change")
            && d.get("expectedSnapshot").is_none()
            && !view.status.is_null();
        (view.syncs, pin.then(|| view.status["snapshotId"].clone()))
    };
    let mut cache = slot.cache.lock().map_err(|_| DB_ERROR)?;
    let mut view = slot.view.lock().map_err(|_| DB_ERROR)?;
    if action == "gitSync" && generation != view.syncs {
        view.pending -= 1;
        return if let Some(err) = &view.last_sync_error {
            Err(err.clone())
        } else {
            Ok(view.status())
        };
    }
    drop(view);
    let result = (|| {
        let file = root.join("knowledge.sqlite");
        let init = cache.snapshot.is_empty() || !file.is_file();
        if init {
            fs::create_dir_all(&root).map_err(|_| DB_ERROR)?
        }
        let db = Connection::open(file).stored()?;
        db.busy_timeout(std::time::Duration::from_secs(5))
            .stored()?;
        if init {
            db.execute_batch(SCHEMA).stored()?;
            let source = db
                .query_row("SELECT * FROM sources WHERE active=1", [], Source::row)
                .optional()
                .stored()?;
            *cache = Cache::default();
            if let Some(source) = source {
                source.validate()?;
                cache.history_count = history_count(&db, &source.id)?;
                if db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM failed_sync WHERE source=?)",
                        [&source.id],
                        |r| r.get(0),
                    )
                    .stored()?
                {
                    cache.error = "上次同步失败，当前显示本机保存的版本。请重新同步。".into()
                }
                cache.source = source;
            }
            cache.snapshot = uuid();
        }
        let mut kb = Knowledge {
            home,
            root: &root,
            project,
            db,
            cache: &mut cache,
            view: &slot.view,
        };
        if init {
            kb.publish_view()?
        }
        if queued_snapshot.is_some_and(|v| v != kb.cache.status()["snapshotId"]) {
            return Err(SNAPSHOT_CHANGED.into());
        }
        let result = kb.dispatch(action, d);
        if matches!(
            action,
            "gitConfigure"
                | "gitSync"
                | "propose"
                | "reject"
                | "approve"
                | "propose_change"
                | "check_updates"
        ) {
            kb.publish_view()?;
        }
        result
    })();
    let mut view = slot.view.lock().map_err(|_| DB_ERROR)?;
    if !cache.snapshot.is_empty() {
        view.status = cache.status()
    }
    view.pending -= 1;
    if scan {
        view.scans -= 1
    }
    if action == "gitSync" {
        view.syncs += 1;
        view.last_sync_error = result.as_ref().err().cloned();
    }
    result
}

fn history_count(db: &Connection, id: &str) -> Result<usize> {
    db.query_row(
        "SELECT COUNT(*) FROM sync_history WHERE source=?",
        [id],
        |r| r.get(0),
    )
    .stored()
}

impl Knowledge<'_> {
    fn publish_view(&self) -> Result<()> {
        let proposals = self.proposals()?;
        let mut view = self.view.lock().map_err(|_| DB_ERROR)?;
        view.status = self.cache.status();
        view.proposals = proposals;
        Ok(())
    }
    fn dir(&self) -> PathBuf {
        self.root.join(format!("{}.git", self.cache.source.id))
    }
    fn files(&mut self) -> Result<Arc<Files>> {
        if let Some(files) = &self.cache.tree {
            return Ok(files.clone());
        }
        let tree = Arc::new(files_at(&self.dir(), &self.cache.source.head, &[])?);
        self.cache.tree = Some(tree.clone());
        Ok(tree)
    }
    fn known(&self, version: &str) -> Result<bool> {
        if !valid_sha(version) {
            return Ok(false);
        }
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM snapshots WHERE source=? AND version=?)",
                params![self.cache.source.id, version],
                |r| r.get(0),
            )
            .stored()
    }
    fn verify_config(&self, d: &Value) -> Result<()> {
        if d.get("expectedSourceId")
            .is_some_and(|id| *id != self.cache.source.id)
        {
            return Err("本机仓库已切换，请重新核对后连接".into());
        }
        if let Some(expected) = d.get("expectedRecommendation") {
            let p = self.live_project()?;
            let actual = &p["credentials"]["git"];
            if p["accessBlocked"] == true
                || actual.is_null() != expected.is_null()
                || actual["branch"] != expected["branch"]
                || actual["remote"] != expected["remote"]
            {
                return Err("团队推荐已变化或不可用，请重新核对后连接".into());
            }
        }
        Ok(())
    }
    fn configure(&mut self, d: &Value) -> Result<Value> {
        self.verify_config(d)?;
        let remote = remote_name(string(&d["remote"]))?;
        let mut branch = string(&d["branch"]).to_owned();
        if branch.is_empty() && (d["branch"].is_null() || d["branch"] == "") {
            self.verify_config(d)?;
            let raw = remote_git(
                self.root,
                &["ls-remote", "--symref", "--", &remote, "HEAD"],
                &remote,
            )?;
            branch = String::from_utf8_lossy(&raw)
                .lines()
                .find_map(|line| {
                    line.strip_prefix("ref: refs/heads/")?
                        .strip_suffix("\tHEAD")
                })
                .ok_or("无法确定默认分支，请指定已有分支。空仓库需先完成首次提交")?
                .into();
        }
        branch_name(&branch)?;
        let previous = self
            .db
            .query_row(
                "SELECT * FROM sources WHERE remote=? AND branch=?",
                params![remote, branch],
                Source::row,
            )
            .optional()
            .stored()?;
        if let Some(ref old) = previous {
            old.validate()?;
        }
        let source = previous.unwrap_or_else(|| Source {
            id: uuid(),
            remote,
            branch,
            ..Default::default()
        });
        let dir = self.root.join(format!("{}.git", source.id));
        fs::create_dir_all(&dir).map_err(|_| DB_ERROR)?;
        git(&dir, &["init", "--bare", "--quiet", "--object-format=sha1"])?;
        self.verify_config(d)?;
        self.refresh(source, Some(d))?;
        Ok(self.cache.status())
    }
    fn sync(&mut self) -> Result<()> {
        self.refresh(self.cache.source.clone(), None)
    }
    fn refresh(&mut self, mut source: Source, d: Option<&Value>) -> Result<()> {
        self.view.lock().map_err(|_| DB_ERROR)?.refreshing = true;
        let mut checking = false;
        let result = (|| {
            let dir = self.root.join(format!("{}.git", source.id));
            let spec = format!("+refs/heads/{}:refs/gateway/current", source.branch);
            remote_git(
                &dir,
                &[
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--",
                    &source.remote,
                    &spec,
                ],
                &source.remote,
            )?;
            let head = sha(&git(
                &dir,
                &["rev-parse", "--verify", "refs/gateway/current^{commit}"],
            )?)?;
            let switched = self.cache.source.id != source.id;
            let changed = switched || self.cache.source.head != head;
            let files = if changed {
                Arc::new(files_at(&dir, &head, &[])?)
            } else {
                self.files()?
            };
            let mut summary = String::new();
            if source.head != head {
                git(
                    &dir,
                    &["update-ref", &format!("refs/snapshots/{head}"), &head],
                )?;
                if let Ok(bytes) = git(
                    &dir,
                    &[
                        "log",
                        "-1",
                        "--no-show-signature",
                        "--format=%s",
                        &head,
                        "--",
                    ],
                ) {
                    let text = String::from_utf8_lossy(&bytes);
                    summary = String::from_utf16_lossy(
                        &text.trim().encode_utf16().take(220).collect::<Vec<_>>(),
                    );
                }
            }
            if let Some(d) = d {
                checking = true;
                self.verify_config(d)?;
                checking = false;
            }
            let time = now();
            let id = &source.id;
            let tx = self
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .stored()?;
            tx.execute("UPDATE sources SET active=0 WHERE active=1", [])
                .stored()?;
            tx.execute("INSERT INTO sources(id,remote,branch,head,lastSync,active) VALUES(?,?,?,?,?,1)
                ON CONFLICT(id) DO UPDATE SET head=excluded.head,lastSync=excluded.lastSync,active=1",params![id,source.remote,source.branch,head,time]).stored()?;
            tx.execute(
                "INSERT OR IGNORE INTO snapshots VALUES(?,?)",
                params![id, head],
            )
            .stored()?;
            tx.execute("DELETE FROM failed_sync WHERE source=?", [id])
                .stored()?;
            if head != source.head {
                tx.execute(
                    "INSERT INTO sync_history(source,base,head,at,summary) VALUES(?,?,?,?,?)",
                    params![
                        id,
                        (!source.head.is_empty()).then_some(&source.head),
                        head,
                        time,
                        summary
                    ],
                )
                .stored()?;
            }
            tx.execute("UPDATE proposals SET status='stale',updatedAt=? WHERE source=? AND status='pending' AND base<>?",params![time,id,head]).stored()?;
            for row in rows(
                &tx,
                "SELECT id,path,object FROM proposals WHERE source=? AND status='pushed'",
                [id],
            )? {
                if files
                    .get(string(&row["path"]))
                    .is_some_and(|entry| entry.regular && row["object"] == entry.object)
                {
                    tx.execute(
                        "UPDATE proposals SET status='published',updatedAt=? WHERE id=?",
                        params![time, string(&row["id"])],
                    )
                    .stored()?;
                }
            }
            let count = history_count(&tx, id)?;
            tx.commit().stored()?;
            if switched {
                self.cache.reads.clear();
                self.cache.order.clear();
            }
            if changed {
                self.cache.snapshot = uuid();
                self.cache.search = SearchCache::default();
            }
            source.head = head;
            source.last_sync = time;
            self.cache.history_count = count;
            self.cache.source = source.clone();
            self.cache.tree = Some(files);
            self.cache.error.clear();
            Ok(())
        })();
        self.view.lock().map_err(|_| DB_ERROR)?.refreshing = false;
        if let Err(ref err) = result {
            if !checking && self.cache.source.id == source.id {
                self.cache.error = String::clone(err);
                self.db
                    .execute("INSERT OR IGNORE INTO failed_sync VALUES(?)", [&source.id])
                    .stored()?;
            }
        }
        result
    }
    fn list(&mut self, d: &Value, agent: bool) -> Result<Value> {
        let files = self.files()?;
        let dir = self.dir();
        self.cache
            .search
            .search(&dir, &self.cache.source.head, &files, d, agent)
    }
    fn read(&mut self, d: &Value, agent: bool) -> Result<Value> {
        let path = if agent {
            field(&d["path"], 1024, false)?
        } else {
            string(&d["path"])
        };
        file_path(path)?;
        let version = if !agent && !d["version"].is_null() {
            string(&d["version"]).to_owned()
        } else {
            self.cache.source.head.clone()
        };
        if !self.known(&version)? {
            return Err("只能读取已同步的发布版本".into());
        }
        let files = if version == self.cache.source.head {
            self.files()?
        } else {
            Arc::new(files_at(&self.dir(), &version, &[path])?)
        };
        let entry = files.get(path).ok_or("该版本中找不到文件")?;
        let content = read_blob(&self.dir(), Some(entry))?;
        self.cache
            .remember(format!("{version}:{path}"), Some(entry.object.clone()));
        self.cache.reads_version += 1;
        let mut doc = json!({"path":path,"content":content,"version":version});
        if agent {
            doc["sourceId"] = json!(self.cache.source.id);
            doc["snapshotId"] = json!(self.cache.snapshot);
            doc["branch"] = json!(self.cache.source.branch);
            doc["lastSync"] = json!(self.cache.source.last_sync);
            doc["stale"] = json!(!self.cache.error.is_empty());
        }
        Ok(doc)
    }
    fn dispatch(&mut self, action: &str, d: &Value) -> Result<Value> {
        let project = self.project;
        let id = string(&d["id"]);
        let status = self.cache.status();
        match action {
            "status" => return Ok(status),
            "proposals" => return self.proposals(),
            "questionSource" => return self.question_source(&d["id"], d.get("page")),
            "gitConfigure" => return self.configure(d),
            "handoffKnowledge" => return discovery::handoff(project, d, &status, Some(self)),
            "find_context" => return discovery::find(self.home, project, d, &status, Some(self)),
            "check_updates" if self.cache.source.head.is_empty() => {
                return Ok(json!({"configured":false,"changes":null,"snapshotId":null}))
            }
            _ => {}
        }
        if self.cache.source.head.is_empty() {
            return Err("请先连接项目 Git 仓库".into());
        }
        if matches!(
            action,
            "gitList"
                | "gitRead"
                | "read_file"
                | "search_files"
                | "propose"
                | "propose_change"
                | "handoff"
        ) && d
            .get("expectedSnapshot")
            .is_some_and(|s| *s != self.cache.snapshot)
        {
            return Err(SNAPSHOT_CHANGED.into());
        }
        let actor = || agent(project, &d["actor"]);
        match action {
            "gitSync" => {
                self.sync()?;
                Ok(self.cache.status())
            }
            "gitList" => self.list(d, false),
            "search_files" => {
                actor()?;
                let mut list = self.list(d, true)?;
                for row in list.as_array_mut().ok_or(DB_ERROR)? {
                    row["snapshotId"] = json!(self.cache.snapshot);
                    row["stale"] = json!(!self.cache.error.is_empty());
                }
                Ok(list)
            }
            "gitRead" => self.read(d, false),
            "read_file" => {
                actor()?;
                self.read(d, true)
            }
            "propose" => self.propose(d, None),
            "propose_change" => self.propose(d, Some(actor()?)),
            "review" => self.review(id),
            "approve" => self.approve(id, d),
            "reject" => self.reject(id),
            "gitReapply" => changes::reapply(&self.dir(), &self.find(id)?, &self.cache.source.head),
            "publishedSources" => self.published_sources(d["id"].as_str()),
            "publishedLinks" | "linkPublished" => {
                self.published_links(d, action == "linkPublished")
            }
            "change_status" => {
                let a = actor()?;
                if array(&a["proposals"]).contains(&d["id"]) {
                    return self.find(id).map_err(|_| "未找到本人提议".into());
                }
                Err("未找到本人提议".into())
            }
            "gitReferences" => {
                let paths = array(&project["spaces"])
                    .iter()
                    .filter(|s| d["spaceId"].is_null() || s["id"] == d["spaceId"])
                    .flat_map(|s| array(&s["refs"]))
                    .cloned()
                    .collect::<Vec<_>>();
                self.references(&paths)
            }
            "references" => self.references(array(&d["paths"])),
            "handoff" => self.handoff(array(&d["paths"]), &d["reads"]),
            "gitActivity" => self.activity(),
            "checkUpdates" => self.updates(&d["reads"], false),
            "check_updates" => self.updates(reads(actor()?, &self.cache.source.id), true),
            "gitChanges" | "gitDiff" => {
                let base = string(&d["base"]);
                let head = string(&d["head"]);
                if !self.known(base)? || !self.known(head)? {
                    return Err("只能比较本仓库已同步的发布版本".into());
                }
                if action == "gitChanges" {
                    changes::changed_paths(
                        &self.dir(),
                        base,
                        head,
                        offset(d.get("offset"), "请检查分页参数")?,
                    )
                } else {
                    changes::diff(&self.dir(), base, head, string(&d["path"]))
                }
            }
            _ => Err("未知资料操作".into()),
        }
    }
}

fn agent<'a>(p: &'a Value, id: &Value) -> Result<&'a Value> {
    array(&p["agents"])
        .iter()
        .find(|a| a["id"] == *id && a["paused"] != true)
        .ok_or_else(|| DENIED.into())
}
fn reads<'a>(a: &'a Value, source: &str) -> &'a Value {
    a["readsBySource"]
        .get(source)
        .filter(|v| v.is_object())
        .unwrap_or(&a["reads"])
}

pub fn source_alignment(project: &Value, status: &Value) -> Value {
    let suggested = &project["credentials"]["git"];
    let (team, matches) = if suggested.is_null() {
        ("none", None)
    } else if status["configured"] != true {
        ("not_connected", None)
    } else if suggested["remote"] == status["remote"] && suggested["branch"] == status["branch"] {
        ("aligned", Some(true))
    } else {
        ("different", Some(false))
    };
    json!({"teamSource":team,"matchesTeamSource":matches})
}
