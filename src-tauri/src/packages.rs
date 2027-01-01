//! Local packages. All executables use the same manifest, digest, version rules and store.
//! A distribution is a source for first install or restore, never a fallback after removal.
use crate::{
    catalog,
    driver_process::{Pool, PROCESS_LIMIT},
    engine::*,
    operations::{self, bounded, dialog},
    service::Reply,
    Paths,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};
pub type Records = BTreeMap<String, Value>;
const BAD: &str = "插件包无效或文件已被修改，请重新选择完整的插件包";
const IO: &str = "无法保存插件，请检查磁盘空间和目录权限";
pub fn load(db: &Connection) -> Result<Records, String> {
    use rusqlite::OptionalExtension;
    let raw = db
        .query_row(
            "SELECT data FROM ui_preferences WHERE scope='driver-packages'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|_| IO)?;
    let records: Records = serde_json::from_str(raw.as_deref().unwrap_or("{}")).map_err(|_| BAD)?;
    for (id, r) in &records {
        if r["manifest"]["id"] != *id
            || r["managed"] != true
            || manifest(r["manifest"].clone())? != r["manifest"]
            || !valid_digest(name(&r["sha256"]))
        {
            return Err(BAD.into());
        }
    }
    Ok(records)
}
fn valid_digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|v| v.is_ascii_hexdigit())
}
fn manifest(m: Value) -> Reply {
    let policy = catalog::packaged_by_id(name(&m["id"]));
    let m = operations::validate_package(m)?;
    if m["transport"] != "process"
        || matches!(
            name(&m["id"]),
            "config" | "pi" | "hermes" | "con" | "prn" | "aux" | "nul"
        )
    {
        return Err(BAD.into());
    }
    if let Some(policy) = policy {
        if ["label", "shell", "sessionEnv", "extension"]
            .iter()
            .any(|k| policy[*k] != m[*k])
        {
            return Err("插件包与当前工具的身份不符".into());
        }
    }
    Ok(m)
}
fn directory(path: &Path, create: bool) -> Result<(), String> {
    if create && !path.exists() {
        fs::create_dir(path).map_err(|_| IO)?;
    }
    let meta = fs::symlink_metadata(path).map_err(|_| IO)?;
    if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
        return Err(BAD.into());
    }
    Ok(())
}
fn folder(home: &Path, r: &Value, create: bool) -> Result<PathBuf, String> {
    let digest = name(&r["sha256"]);
    let id = name(&r["manifest"]["id"]);
    if !valid_digest(digest)
        || id.len() < 2
        || id.len() > 40
        || !id
            .bytes()
            .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
    {
        return Err(BAD.into());
    }
    let base = home.join("agent-drivers");
    directory(&base, create)?;
    let parent = base.join(id);
    directory(&parent, create)?;
    // Permissions persist across upgrades, but do not form part of the content address.
    let mut package = r.clone();
    package.as_object_mut().ok_or(BAD)?.remove("installationId");
    Ok(parent.join(hash(package.to_string().as_bytes())))
}
pub fn executable(home: &Path, r: &Value) -> Result<PathBuf, String> {
    let dir = folder(home, r, false)?;
    directory(&dir, false)?;
    let m = bounded(&dir.join("plugin.json"), 16384)?;
    if serde_json::from_slice::<Value>(&m).map_err(|_| BAD)? != r["manifest"] {
        return Err(BAD.into());
    }
    Ok(dir.join("driver.exe"))
}
// Windows can keep an executable mapped briefly after its process exits.
// Retry only transient sharing/access failures. Never replace the old folder on failure.
fn settle(mut op: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for delay in [15, 35, 70, 120, 200, 300] {
        match op() {
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33 | 145)) => {
                std::thread::sleep(std::time::Duration::from_millis(delay))
            }
            result => return result,
        }
    }
    op()
}
fn erase(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    directory(dir, false)?;
    for file in ["driver.exe", "plugin.json"] {
        let f = dir.join(file);
        if f.exists() {
            settle(|| fs::remove_file(&f)).map_err(|_| "插件文件正在使用，请稍后重试")?;
        }
    }
    settle(|| fs::remove_dir(dir)).map_err(|_| "插件目录中有额外文件，已保留".into())
}
pub struct Package {
    pub record: Value,
    body: Vec<u8>,
}
impl Package {
    fn from_bytes(m: Value, body: Vec<u8>) -> Result<Self, String> {
        let manifest = manifest(m)?;
        if body.len() < 64 || body.len() as u64 > PROCESS_LIMIT || !body.starts_with(b"MZ") {
            return Err(BAD.into());
        }
        Ok(Self {
            record: json!({"manifest":manifest,"sha256":hash(&body),"managed":true}),
            body,
        })
    }
    pub(crate) fn from_dir(dir: &Path) -> Result<Self, String> {
        directory(dir, false)?;
        let m =
            serde_json::from_slice(&bounded(&dir.join("plugin.json"), 16384)?).map_err(|_| BAD)?;
        Self::from_bytes(m, bounded(&dir.join("driver.exe"), PROCESS_LIMIT)?)
    }
    fn stage(&self, home: &Path) -> Result<PathBuf, String> {
        let dir = folder(home, &self.record, true)?;
        if dir.exists() {
            if Self::from_dir(&dir)?.record != self.record {
                return Err(BAD.into());
            }
            return Ok(dir);
        }
        let temp = dir.with_file_name(format!(".stage-{}", guid()));
        fs::create_dir(&temp).map_err(|_| IO)?;
        let stage = || -> Result<(), String> {
            fs::write(
                temp.join("plugin.json"),
                self.record["manifest"].to_string(),
            )
            .map_err(|_| IO)?;
            fs::write(temp.join("driver.exe"), &self.body).map_err(|_| IO)?;
            if Self::from_dir(&temp)?.record != self.record {
                return Err(BAD.into());
            }
            settle(|| fs::rename(&temp, &dir)).map_err(|_| IO.to_owned())
        };
        if let Err(e) = stage() {
            let _ = erase(&temp);
            return Err(e);
        }
        Ok(dir)
    }
}
pub(crate) fn source(paths: &Paths, id: &str) -> Result<Package, String> {
    let p = catalog::packaged_by_id(id).ok_or(BAD)?;
    let dir = if paths.app == paths.root && !cfg!(test) {
        paths.root.join("artifacts/dev-drivers")
    } else {
        paths.root.join("resources/drivers")
    }
    .join(id);
    let package = if dir.exists() {
        Package::from_dir(&dir)?
    } else if cfg!(test) || paths.app == paths.root {
        development(p)?
    } else {
        return Err("安装包中没有找到此插件，请选择本地插件包".into());
    };
    if package.record["manifest"]["id"] != id {
        return Err(BAD.into());
    }
    Ok(package)
}
fn development(p: &Value) -> Result<Package, String> {
    let id = name(&p["id"]);
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("plugins/kude");
    let mut raw = p.clone();
    raw.as_object_mut().unwrap().retain(|k, _| {
        matches!(
            k.as_str(),
            "schemaVersion"
                | "id"
                | "label"
                | "version"
                | "transport"
                | "sessionEnv"
                | "icon"
                | "shell"
                | "extension"
                | "openSession"
                | "format"
                | "hint"
                | "lifecycle"
                | "resumeSession"
        )
    });
    let target = option_env!("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute())
        .unwrap_or(root.join("target"));
    let file = target.join("release").join(format!("kude-{id}.exe"));
    Package::from_bytes(raw, bounded(&file, PROCESS_LIMIT)?)
}
fn version(v: &Value) -> Result<(Vec<u64>, bool, Vec<(bool, u64, String)>), String> {
    let s = name(v);
    let (base, pre) = s.split_once('-').unwrap_or((s, ""));
    let nums = base
        .split('.')
        .map(|n| n.parse())
        .collect::<Result<Vec<u64>, _>>()
        .map_err(|_| BAD)?;
    let mut parts = vec![];
    if !pre.is_empty() {
        for a in pre.split('.') {
            if a.is_empty() {
                return Err(BAD.into());
            }
            parts.push(match a.parse::<u64>() {
                Ok(n) => (false, n, String::new()),
                Err(_) => (true, 0, a.to_owned()),
            })
        }
    }
    Ok((nums, pre.is_empty(), parts))
}
fn newer(a: &Value, b: &Value) -> bool {
    version(&a["version"]).is_ok_and(|x| version(&b["version"]).is_ok_and(|y| x > y))
}
impl Pool {
    pub fn provision(&mut self, db: &Connection, paths: &Paths) -> Result<(), String> {
        for r in self.installed.values() {
            let dir = folder(&paths.home, r, true)?;
            let parked = dir.with_extension("retired");
            if !dir.exists() && parked.exists() {
                directory(&parked, false)?;
                settle(|| fs::rename(&parked, &dir)).map_err(|_| IO)?;
            }
        }
        for policy in catalog::packaged() {
            let id = name(&policy["id"]);
            if self.unloaded.contains(id) || self.installed.contains_key(id) {
                continue;
            }
            if let Err(_issue) =
                source(paths, id).and_then(|pkg| self.change(db, &paths.home, id, Some(pkg)))
            {
                #[cfg(test)]
                eprintln!("Provision {id}: {_issue}");
                // A broken distribution package must not block other tools or the desktop.
                self.unloaded.insert(id.to_owned());
            }
        }
        Ok(())
    }
    pub fn inventory(&self) -> Value {
        Value::Array(
            self.installed
                .iter()
                .map(|(id, r)| {
                    let mut m = r["manifest"].clone();
                    if let Some(p) = catalog::packaged_by_id(id).filter(|v| newer(v, &m)) {
                        m["availableVersion"] = p["version"].clone();
                    }
                    m
                })
                .collect(),
        )
    }
    pub fn hydrate(&self, p: &mut Value) {
        let mut list = list(&p["driverPlugins"])
            .iter()
            .filter(|r| r["managed"] != true)
            .cloned()
            .collect::<Vec<_>>();
        for (id, r) in &self.installed {
            if catalog::packaged_by_id(id).is_none()
                && !list.iter().any(|v| v["manifest"]["id"] == *id)
            {
                list.push(r.clone())
            }
        }
        let mut disabled = crate::engine::list(&p["disabledPlugins"]).to_vec();
        for entry in &list {
            let id = &entry["manifest"]["id"];
            if entry["managed"] == true
                && !crate::engine::list(&p["enabledPackages"]).contains(&entry["installationId"])
                && !disabled.contains(id)
            {
                disabled.push(id.clone());
            }
        }
        if !disabled.is_empty() {
            p["disabledPlugins"] = json!(disabled)
        }
        if !list.is_empty() || p.get("driverPlugins").is_some() {
            p["driverPlugins"] = json!(list)
        }
    }
    pub fn change(
        &mut self,
        db: &Connection,
        home: &Path,
        id: &str,
        next: Option<Package>,
    ) -> Reply {
        let _guard = crate::driver_process::Management::acquire(home, id)?;
        let old = self.installed.get(id).cloned();
        let mut all = self.installed.clone();
        let mut off = self.unloaded.clone();
        let new_dir = if let Some(pkg) = next {
            let m = &pkg.record["manifest"];
            version(&m["version"])?;
            if m["id"] != id {
                return Err("选中的插件与要更新的插件不一致".into());
            }
            if let Some(old) = &old {
                if old["manifest"] == pkg.record["manifest"]
                    && old["sha256"] == pkg.record["sha256"]
                {
                    return Ok(json!({"unchanged":true,"id":id}));
                }
                if !newer(m, &old["manifest"]) {
                    return Err("请选择版本号更高的插件包".into());
                }
            }
            let path = pkg.stage(home)?;
            if let Err(err) = crate::driver_process::preflight(home, &pkg.record) {
                let _ = erase(&path);
                return Err(err);
            }
            off.remove(id);
            let mut record = pkg.record;
            if catalog::packaged_by_id(id).is_none() {
                // A reinstall must not inherit project consent from a previous installation.
                record["installationId"] = old
                    .as_ref()
                    .and_then(|r| r.get("installationId"))
                    .cloned()
                    .unwrap_or_else(|| json!(guid()));
            }
            all.insert(id.to_owned(), record);
            Some(path)
        } else {
            if all.remove(id).is_none() {
                return Err("插件尚未安装".into());
            }
            if catalog::packaged_by_id(id).is_some() {
                off.insert(id.into());
            }
            None
        };
        if let Some(r) = &old {
            self.remove(r)
        }
        let retired = if let Some(old) = old.as_ref() {
            let dir = folder(home, old, false)?;
            if dir.exists() {
                directory(&dir, false)?;
                let tmp = dir.with_extension("retired");
                if settle(|| fs::rename(&dir, &tmp)).is_err() {
                    if let Some(path) = new_dir {
                        let _ = erase(&path);
                    }
                    return Err("插件正在使用，请稍后重试".into());
                }
                Some((dir, tmp))
            } else {
                None
            }
        } else {
            None
        };
        let persist = || -> Result<(), String> {
            let tx = db.unchecked_transaction().map_err(|_| IO)?;
            for (key, data) in [
                ("driver-packages", json!(all)),
                ("unloaded-adapters", json!(off)),
            ] {
                tx.execute("INSERT INTO ui_preferences(scope,data) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data",rusqlite::params![key,data.to_string()]).map_err(|_|IO)?;
            }
            tx.commit().map_err(|_| IO.to_owned())
        };
        if let Err(e) = persist() {
            if let Some((dir, tmp)) = retired {
                settle(|| fs::rename(&tmp, &dir)).map_err(|_| IO)?
            }
            if let Some(path) = new_dir {
                let _ = erase(&path);
            }
            return Err(e);
        }
        self.installed = all;
        self.unloaded = off;
        let mut cleanup = false;
        if let Some((dir, tmp)) = retired {
            cleanup = erase(&tmp).is_err();
            let _ = fs::remove_dir(dir.parent().unwrap());
        }
        Ok(json!({"id":id,"loaded":new_dir.is_some(),"cleanupPending":cleanup}))
    }
}
pub fn import_selected(c: &mut Core, path: PathBuf) -> Reply {
    selected(c, &json!({"method":"import"}), Some(path))
}
pub fn action(c: &mut Core, d: &Value) -> Reply {
    selected(c, d, None)
}
fn selected(c: &mut Core, d: &Value, file: Option<PathBuf>) -> Reply {
    let mut id = name(&d["pluginId"]).to_owned();
    let op = name(&d["method"]);
    let mut path = None;
    let pkg = match op {
        "remove" => None,
        "restore" | "upgrade" => Some(source(&c.paths, &id)?),
        "import" | "update" => {
            let v = if let Some(f) = file {
                json!(f)
            } else {
                dialog(c, "chooseDriver", &Value::Null)?
            };
            let Some(file) = v.as_str().map(PathBuf::from) else {
                return Ok(json!({"cancelled":true}));
            };
            if file.file_name() != Some(std::ffi::OsStr::new("plugin.json")) {
                return Err(BAD.into());
            }
            let pkg = Package::from_dir(file.parent().ok_or(BAD)?)?;
            if op == "import" {
                id = name(&pkg.record["manifest"]["id"]).to_owned()
            }
            path = Some(file);
            Some(pkg)
        }
        _ => return Err(BAD.into()),
    };
    let old = c.drivers.installed.get(&id);
    let r = pkg.as_ref().map(|p| &p.record).or(old).ok_or(BAD)?;
    let m = &r["manifest"];
    if m["id"] != id {
        return Err("选择的插件包与当前工具不符".into());
    }
    if matches!(op, "update" | "upgrade") && old.is_none() {
        return Err("请先安装插件".into());
    }
    if let Some(new) = &pkg {
        if let Some(o) = old {
            if !newer(m, &o["manifest"]) {
                return Err("请选择版本号更高的插件包".into());
            }
        }
        if path.is_some() && catalog::packaged_by_id(&id).is_some() && op != "update" {
            return Err("请在对应工具下选择「从文件更新」，核对替换的插件".into());
        }
        if new.record["manifest"]["id"] != id {
            return Err(BAD.into());
        }
        let label = name(&m["label"]).to_lowercase();
        for p in c.projects.values() {
            let records = list(&p["driverPlugins"]);
            if records.len() >= 32 && old.is_none() && catalog::packaged_by_id(&id).is_none() {
                return Err("项目的驱动数量已达上限".into());
            }
            if records
                .iter()
                .filter(|r| r["managed"] != true)
                .map(|r| &r["manifest"])
                .chain(list(&p["localPlugins"]))
                .any(|v| v["id"] == id || name(&v["label"]).to_lowercase() == label)
            {
                return Err("项目中已有同名插件".into());
            }
        }
        if catalog::packaged()
            .iter()
            .chain(c.drivers.installed.values().map(|r| &r["manifest"]))
            .any(|v| v["id"] != id && name(&v["label"]).to_lowercase() == label)
        {
            return Err("已有同名插件".into());
        }
    }
    if !c.jobs.is_empty() {
        return Err("请等待当前操作完成".into());
    }
    for (pid, p) in &c.projects {
        for a in list(&p["agents"])
            .iter()
            .filter(|a| a["sample"] != true && operations::plugin_id(a) == id)
        {
            if pkg.is_none() {
                return Err(format!(
                    "「{}」仍在使用此插件，请先移除关联会话",
                    name(&p["name"])
                ));
            }
            if crate::sessions::busy(c, pid, name(&a["id"])) {
                return Err("请先暂停关联会话的自动收信，再更新插件".into());
            }
        }
    }
    let args = json!({"label":m["label"],"version":m["version"],"oldVersion":old.map(|r|&r["manifest"]["version"]),"loaded":pkg.is_some(),"sha256":r["sha256"],"path":path,"method":op});
    if dialog(c, "confirmPackage", &args)? != true {
        return Ok(json!({"cancelled":true}));
    }
    let grant = old.map(|r| r["installationId"].clone()).unwrap_or_default();
    let result = c.drivers.change(&c.db, &c.paths.home, &id, pkg)?;
    for p in c.projects.values_mut() {
        if op == "remove" {
            if let Some(ids) = p["enabledPackages"].as_array_mut() {
                ids.retain(|k| k != &grant)
            }
        }
        c.drivers.hydrate(p)
    }
    c.notify();
    Ok(result)
}

#[test]
fn packages_update_and_uninstall_independently() {
    let home = std::env::temp_dir().join(format!("kude-packages-{}", guid()));
    fs::create_dir(&home).unwrap();
    let paths = Paths {
        home: home.clone(),
        root: home.clone(),
        app: home.clone(),
        legacy: home.clone(),
    };
    crate::store::initialize(&home).unwrap();
    let db = crate::store::open(&home).unwrap();
    let mut pool = Pool::load(&db).unwrap();
    let bad_dir = home.join("resources/drivers/codex");
    fs::create_dir_all(&bad_dir).unwrap();
    pool.provision(&db, &paths).unwrap();
    assert_eq!(pool.installed.len(), 2);
    assert!(pool.unloaded.contains("codex"));
    fs::remove_dir(&bad_dir).unwrap();
    pool.change(&db, &home, "codex", Some(source(&paths, "codex").unwrap()))
        .unwrap();
    assert_eq!(pool.installed.len(), 3);
    for policy in catalog::packaged() {
        let id = name(&policy["id"]);
        let peers = pool.installed.clone();
        let previous = &peers[id];
        let old = executable(&home, previous).unwrap();
        let mut m = previous["manifest"].clone();
        m["version"] = json!("5.0.1");
        let invalid =
            Package::from_bytes(m.clone(), [b"MZ".as_slice(), &[0; 90]].concat()).unwrap();
        assert!(pool.change(&db, &home, id, Some(invalid)).is_err());
        assert_eq!(pool.installed, peers);
        assert!(old.is_file());
        let package = Package::from_bytes(m.clone(), fs::read(&old).unwrap()).unwrap();
        db.execute_batch("CREATE TEMP TRIGGER fail_save BEFORE UPDATE ON ui_preferences BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
        assert!(pool.change(&db, &home, id, Some(package)).is_err());
        db.execute_batch("DROP TRIGGER fail_save;").unwrap();
        assert_eq!(load(&db).unwrap(), peers);
        assert!(old.is_file());
        let package = Package::from_bytes(m, fs::read(&old).unwrap()).unwrap();
        pool.change(&db, &home, id, Some(package)).unwrap();
        assert!(!old.exists());
        pool = Pool::load(&db).unwrap();
        pool.provision(&db, &paths).unwrap();
        assert_eq!(pool.installed[id]["manifest"]["version"], "5.0.1");
        assert!(pool
            .change(&db, &home, id, Some(source(&paths, id).unwrap()))
            .is_err());
        let path = executable(&home, &pool.installed[id]).unwrap();
        let guard = crate::driver_process::Management::acquire(&home, id).unwrap();
        assert!(pool.change(&db, &home, id, None).is_err());
        drop(guard);
        // Hold the driver without FILE_SHARE_DELETE even after the process exits.
        use std::os::windows::fs::OpenOptionsExt;
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(90));
            drop(held);
        });
        pool.change(&db, &home, id, None).unwrap();
        release.join().unwrap();
        assert!(!path.exists());
        pool = Pool::load(&db).unwrap();
        pool.provision(&db, &paths).unwrap();
        assert!(!pool.installed.contains_key(id));
        for (key, record) in &peers {
            if key != id {
                assert_eq!(&pool.installed[key], record);
                assert!(executable(&home, record).unwrap().is_file())
            }
        }
        pool.change(&db, &home, id, Some(source(&paths, id).unwrap()))
            .unwrap();
        assert_eq!(pool.installed, peers)
    }
    drop(db);
    fs::remove_dir_all(home).unwrap()
}
