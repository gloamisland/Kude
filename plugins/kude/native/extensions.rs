//! Install only the desktop distribution's extension. Renderer input can select a host,
//! never a binary, command, working directory, archive, or plugin source.
use crate::Paths;
use serde_json::{json, Value};
use std::{
    env, fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;

#[cfg(host = "codex")]
include!("../codex/installer.rs");
#[cfg(host = "claude")]
include!("../claude/installer.rs");
#[cfg(host = "deepseek")]
include!("../deepseek-harness/installer.rs");
#[cfg(not(host = "deepseek"))]
include!("marketplace.rs");
const IO: &str = "无法准备扩展文件，请检查安装包和本机数据目录。";
const CONFLICT: &str = "已有其他来源的 kude-local。请在插件管理中核对来源，再重新检查。";
const CLI: &str = "无法读取插件列表。请确认插件管理命令可用，再重新检查。";
#[derive(Clone, Copy)]
struct Host;
impl Host {
    fn parse(id: &str) -> Result<Self, String> {
        crate::sessions::packaged_by_id(id)
            .map(|_| Host)
            .ok_or_else(|| "此驱动不支持所选工具".into())
    }
    fn folder(self) -> &'static str {
        FOLDER
    }
    fn manifest(self) -> &'static str {
        MANIFEST_PATH
    }
}
fn version(dir: &Path, host: Host) -> Result<String, String> {
    let info = crate::read(&dir.join(host.manifest()));
    let name = PACKAGE_NAME;
    if info["name"] != name {
        return Err(IO.into());
    }
    let v = info["version"].as_str().ok_or(IO)?;
    semver(v).ok_or(IO)?;
    Ok(v.into())
}
fn semver(v: &str) -> Option<[u32; 3]> {
    let mut parts = v.split('.');
    let nums = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    parts.next().is_none().then_some(nums)
}
fn plain(path: &Path, dir: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| {
        m.file_attributes() & 0x400 == 0
            && if dir {
                m.is_dir()
            } else {
                m.is_file()
                    && m.len()
                        <= if path.file_name().is_some_and(|n| n == "kude-host.exe") {
                            8 * 1024 * 1024
                        } else {
                            1024 * 1024
                        }
            }
    })
}
fn directory(path: &Path) -> Result<(), String> {
    if !path.try_exists().map_err(|_| IO)? {
        fs::create_dir(path).map_err(|_| IO)?;
    }
    if !plain(path, true) {
        return Err(IO.into());
    }
    Ok(())
}
// The managed path remains stable when the desktop switches versions. Do not
// recursively copy a user directory or follow links into a previous installation.
fn stage(source: &Path, target: &Path, host: Host) -> Result<(), String> {
    let items = FILES;
    fs::create_dir(target).map_err(|_| IO)?;
    for name in items {
        let input = source.join(name);
        for parent in input
            .ancestors()
            .skip(1)
            .take_while(|p| p.starts_with(source))
        {
            if !plain(parent, true) {
                return Err(IO.into());
            }
        }
        if !plain(&input, false) {
            return Err(IO.into());
        }
        let output = target.join(name);
        fs::create_dir_all(output.parent().ok_or(IO)?).map_err(|_| IO)?;
        fs::copy(input, output).map_err(|_| IO)?;
    }
    fs::write(target.join(".kude-managed"), host.folder()).map_err(|_| IO)?;
    Ok(())
}
fn place(source: &Path, base: &Path, host: Host) -> Result<PathBuf, String> {
    directory(base)?;
    let dest = base.join(host.folder());
    let v = version(source, host)?;
    let prior = dest.try_exists().map_err(|_| IO)?;
    if prior {
        let marker = dest.join(".kude-managed");
        if !plain(&dest, true)
            || !plain(&marker, false)
            || fs::read_to_string(marker).ok().as_deref() != Some(host.folder())
        {
            return Err(CONFLICT.into());
        }
        let old = version(&dest, host)?;
        if semver(&old) > semver(&v) {
            return Err("本机已有更新的扩展，请更新 Kude。".into());
        }
    }
    let tmp = base.join(format!(".stage-{}", uuid::Uuid::new_v4()));
    let backup = base.join(format!(".previous-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        stage(source, &tmp, host)?;
        if prior {
            if same_tree(&tmp, &dest) {
                fs::remove_dir_all(&tmp).map_err(|_| IO)?;
                return Ok(dest.clone());
            }
            fs::rename(&dest, &backup).map_err(|_| IO)?;
        }
        if fs::rename(&tmp, &dest).is_err() {
            if prior {
                let _ = fs::rename(&backup, &dest);
            }
            return Err(IO.into());
        }
        Ok(dest.clone())
    })();
    if result.is_err() && plain(&tmp, true) {
        let _ = fs::remove_dir_all(tmp);
    }
    result
}
fn same_tree(a: &Path, b: &Path) -> bool {
    if !plain(a, true) || !plain(b, true) {
        return false;
    }
    let (Ok(left), Ok(right)) = (fs::read_dir(a), fs::read_dir(b)) else {
        return false;
    };
    let mut count = 0;
    for item in left {
        let Ok(item) = item else { return false };
        let p = item.path();
        let q = b.join(item.file_name());
        if plain(&p, true) {
            if !same_tree(&p, &q) {
                return false;
            }
        } else if !plain(&p, false)
            || !plain(&q, false)
            || !matches!((fs::read(p),fs::read(q)),(Ok(x),Ok(y)) if x==y)
        {
            return false;
        }
        count += 1;
    }
    count == right.count()
}

struct Client {
    host: Host,
    exe: PathBuf,
    cwd: PathBuf,
    isolated: bool,
}
impl Client {
    fn command(&self) -> Result<Command, String> {
        let mut cmd = Command::new(&self.exe);
        self.configure(&mut cmd)?;
        cmd.current_dir(&self.cwd)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .creation_flags(0x08000000)
            .kill_on_drop(true);

        for key in [
            "NODE_OPTIONS",
            "NODE_PATH",
            "CLAUDECODE",
            "CODEX_THREAD_ID",
            "CLAUDE_CODE_SESSION_ID",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        ] {
            cmd.env_remove(key);
        }
        if self.isolated {
            cmd.env("CODEX_HOME", self.cwd.join("codex"))
                .env("CLAUDE_CONFIG_DIR", self.cwd.join("claude"));
        }
        Ok(cmd)
    }
    async fn call(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        let mut cmd = self.command()?;
        cmd.args(args);
        #[cfg(host = "deepseek")]
        if self.isolated {
            cmd.arg("--store-dir").arg(self.cwd.join("test-store"));
        }
        let checking = args.contains(&"list");
        let timeout = if checking { 12 } else { 45 };
        let result = tokio::time::timeout(Duration::from_secs(timeout), cmd.output())
            .await
            .map_err(|_| {
                if checking {
                    "查询插件列表超时。请重新检查，或打开扩展文件夹手动安装。"
                } else {
                    "安装未在 45 秒内完成。请先重新检查版本，避免重复安装。"
                }
            })?
            .map_err(|_| "无法启动插件管理命令。请确认程序已安装且可以正常打开。")?;
        if !result.status.success() || result.stdout.len() > 8_388_608 {
            return Err(if checking {
                CLI
            } else if args.contains(&"marketplace") {
                "未能添加本地插件源。请在插件管理中检查 kude-local 的来源。"
            } else {
                "安装未完成。请关闭占用旧插件的会话，再检查版本并重试。"
            }
            .into());
        }
        Ok(result.stdout)
    }
}

pub async fn handle(paths: Paths, id: &str, op: &str) -> Result<Value, String> {
    let host = Host::parse(id)?;
    let label = crate::sessions::packaged_by_id(id)
        .and_then(|p| p["label"].as_str())
        .ok_or("不支持此扩展")?;
    manage(paths, host, op)
        .await
        .map_err(|e| format!("{label} · {e}"))
}

// Release binaries carry only their own host extension. A standalone build
// without assets uses the staged development tree for local CLI testing.
static ASSETS: &[(&str, &[u8])] = include!(concat!(std::env!("OUT_DIR"), "/assets.rs"));
struct Staged(PathBuf);
impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn embedded() -> Result<Staged, String> {
    let dir = env::temp_dir().join(format!("kude-extension-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).map_err(|_| IO)?;
    let stage = Staged(dir);
    for &(rel, body) in ASSETS {
        let path = stage.0.join(rel);
        fs::create_dir_all(path.parent().ok_or(IO)?).map_err(|_| IO)?;
        fs::write(path, body).map_err(|_| IO)?;
    }
    Ok(stage)
}
async fn manage(paths: Paths, host: Host, op: &str) -> Result<Value, String> {
    let source = paths
        .root
        .join(if paths.app == paths.root {
            "artifacts/dev-extensions"
        } else {
            "resources/extensions"
        })
        .join(host.folder());
    let embedded = if ASSETS.is_empty() || cfg!(test) {
        None
    } else {
        Some(embedded()?)
    };
    let source = embedded
        .as_ref()
        .map(|stage| stage.0.clone())
        .unwrap_or(source);
    let available = version(&source, host)?;
    // Extension links belong to the user, even if Kude uses a temporary project profile.

    if op == "extension-folder" {
        let base = paths.home.join("manual-extensions");
        directory(&base)?;
        let path = place(&source, &base.join(&available), host)?;
        if !crate::smoke() && !crate::open(path.to_str().ok_or(IO)?) {
            return Err("未能打开扩展文件夹".into());
        }
        return Ok(json!({"state":"folder","available":available}));
    }
    let Some(exe) = executable() else {
        return Ok(json!({"state":"manual","available":available}));
    };
    let isolated = crate::smoke() || cfg!(test);
    if isolated {
        directory(&paths.home.join(host.folder()))?;
    }
    let mut base = paths.home.join("agent-extensions");
    if !isolated
        && op == "extension-install"
        && !base.join(host.folder()).try_exists().map_err(|_| IO)?
    {
        let user = dirs::home_dir().ok_or(IO)?.join(".kude");
        directory(&user)?;
        base = user.join("agent-extensions");
    }
    let client = Client {
        exe,
        cwd: paths.home,
        host,
        isolated,
    };
    if !matches!(op, "extension-check" | "extension-install") {
        return Err("未知操作".into());
    }
    client
        .manage(&source, &base, &available, op == "extension-install")
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unknown_host_and_unmanaged_destination() {
        assert!(Host::parse("../codex").is_err());
        assert!(Host::parse("config").is_err());
        for p in crate::sessions::packaged() {
            if p.get("installer").is_some() {
                Host::parse(p["id"].as_str().unwrap()).unwrap();
            }
        }
        assert!(semver("0.10.1") > semver("0.9.2"));
        let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let dest = root.join(FOLDER);
        fs::create_dir_all(&dest).unwrap();
        let manifest = root.join(MANIFEST_PATH);
        fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        fs::write(
            &manifest,
            json!({"name":PACKAGE_NAME,"version":"1.0.0"}).to_string(),
        )
        .unwrap();
        fs::write(dest.join("keep"), "untouched").unwrap();
        assert_eq!(place(&root, &root, Host).unwrap_err(), CONFLICT);
        assert_eq!(fs::read_to_string(dest.join("keep")).unwrap(), "untouched");
        fs::remove_dir_all(&root).unwrap()
    }
    #[test]
    #[ignore = "Requires packaged extensions and real host CLIs in a dedicated temporary profile"]
    fn isolated_host_install() {
        let root = PathBuf::from(env::var_os("KUDE_EXTENSION_TEST_ROOT").unwrap());
        let home = env::temp_dir().join(format!("kude-extensions-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&home).unwrap();
        let paths = Paths {
            root,
            home: home.clone(),
            app: PathBuf::new(),
        };
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let profile=home.join("dsh/profiles/desktop");
                fs::create_dir_all(&profile).unwrap();
                fs::write(profile.join("package.json"),r#"{"name":"dsh-profile-desktop","private":true,"dsh":{"profile":{"bundles":[]}},"dependencies":{}}"#).unwrap();
                for f in ["cordis.yml","cordis.patch.yml"]{fs::write(profile.join(f),"[]\n").unwrap();}
                for id in [crate::name(&crate::sessions::packaged()[0]["id"])] {
                    let check = handle(paths.clone(), id, "extension-check").await.unwrap();
                    assert_eq!(check["state"], "absent", "{id}");
                    if id!="deepseek" {
                        // Stage a lower version in the isolated source, then exercise the
                        // actual host's update command and look up the installed version.
                        let host=Host::parse(id).unwrap();
                        let mut older=paths.clone();
                        older.root=home.join("older");
                        let base=older.root.join("resources/extensions");
                        fs::create_dir_all(&base).unwrap();
                        let dir=place(&paths.root.join("resources/extensions").join(host.folder()),&base,host).unwrap();
                        let manifest=dir.join(host.manifest());
                        let old=check["available"].as_str().unwrap();
                        for f in [manifest,dir.join(".claude-plugin/marketplace.json")] {
                            if f.is_file(){fs::write(&f,fs::read_to_string(&f).unwrap().replace(old,"0.0.1")).unwrap();}
                        }
                        let initial=handle(older,id,"extension-install").await.unwrap();
                        assert_eq!(initial["version"],"0.0.1","{id}");
                        assert_eq!(handle(paths.clone(),id,"extension-check").await.unwrap()["state"],"update","{id}");
                    }
                    for _ in 0..2 {
                        let installed = handle(paths.clone(), id, "extension-install")
                            .await
                            .unwrap_or_else(|e|panic!("{id}: {e}"));
                        assert_eq!(installed["state"], "installed", "{id}");
                        assert_eq!(installed["version"], check["available"]);
                    }
                    assert_eq!(
                        handle(paths.clone(), id, "extension-check").await.unwrap()["state"],
                        "installed"
                    );
                }
                #[cfg(host="deepseek")]
                let folder = place(
                    &paths.root.join("resources/extensions/deepseek-harness"),
                    &home.join("agent-extensions"),
                    Host,
                )
                .unwrap();
                #[cfg(host="deepseek")]
                assert!(folder.join("sdk/client.mjs").is_file());
            });
        fs::remove_dir_all(&home).unwrap();
    }
}
