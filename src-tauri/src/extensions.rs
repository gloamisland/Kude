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

const KEY: &str = "kude@kude-local";
const SOURCE: &str = "kude-local";
const IO: &str = "无法准备扩展文件，请检查安装包和本机数据目录。";
const CONFLICT: &str = "原应用已有另一个同名插件源。请在原应用中管理，Kude 不会覆盖它。";
const CLI: &str = "原应用未完成操作，请检查插件管理权限和客户端版本。";
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Host {
    Codex,
    Claude,
    Harness,
}
impl Host {
    fn parse(id: &str) -> Result<Self, String> {
        match id {
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            "deepseek" => Ok(Self::Harness),
            _ => Err("不支持此扩展".into()),
        }
    }
    fn folder(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Harness => "deepseek-harness",
        }
    }
    fn executable(self) -> Option<PathBuf> {
        let files:&[&str]=match self{
            Self::Codex=>&["codex.exe","node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe"],
            Self::Claude=>&["claude.exe","node_modules/@anthropic-ai/claude-code/bin/claude.exe"],
            Self::Harness=>return harness_exe()
        };
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|d| d.is_absolute() && !d.to_string_lossy().starts_with(r"\\"))
            .flat_map(|dir| files.iter().map(move |file| dir.join(file)))
            .find(|p| p.is_file())
    }
    fn manifest(self) -> &'static str {
        match self {
            Self::Claude => "plugins/kude/.claude-plugin/plugin.json",
            Self::Codex => "plugins/kude/.codex-plugin/plugin.json",
            Self::Harness => "package.json",
        }
    }
}
fn version(dir: &Path, host: Host) -> Result<String, String> {
    let info = crate::window::read(&dir.join(host.manifest()));
    let name = if host == Host::Harness {
        "kude-deepseek-harness"
    } else {
        "kude"
    };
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
    let mut items = if host == Host::Harness {
        vec![
            "index.mjs",
            "package.json",
            "README.md",
            "sdk/host.mjs",
            "sdk/client.mjs",
            "cordis.patch.yml",
            "icon.svg",
        ]
    } else {
        vec![
            "plugins/kude/README.md",
            "plugins/kude/kude-host.exe",
            "plugins/kude/LICENSE",
            "plugins/kude/.mcp.json",
            "plugins/kude/tools.json",
        ]
    };
    match host {
        Host::Codex => items.extend([
            ".agents/plugins/marketplace.json",
            "plugins/kude/assets/icon.png",
            host.manifest(),
        ]),
        Host::Claude => items.extend([
            ".claude-plugin/marketplace.json",
            "plugins/kude/.claude-plugin/icon.png",
            "plugins/kude/hooks/hooks.json",
            host.manifest(),
        ]),
        Host::Harness => {}
    }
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

const DSH_CLI: &str =
    "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js";
fn harness_exe() -> Option<PathBuf> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for root in [
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
            r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ] {
            let Ok(key) = RegKey::predef(hive).open_subkey(root) else {
                continue;
            };
            for name in key.enum_keys().flatten() {
                let Ok(app) = key.open_subkey(name) else {
                    continue;
                };
                if app.get_value::<String, _>("DisplayName").ok().as_deref()
                    != Some("DeepSeek Harness")
                {
                    continue;
                }
                let Ok(location) = app.get_value::<String, _>("InstallLocation") else {
                    continue;
                };
                let path = PathBuf::from(location);
                let exe = path.join("DeepSeek Harness.exe");
                // Invoke only desktop builds that ship the dsh plugin launcher.
                if path.is_absolute()
                    && !path.to_string_lossy().starts_with(r"\\")
                    && exe.is_file()
                    && path.join("resources/app.asar").is_file()
                    && fs::read_to_string(path.join("resources/runtime/cli/bin/dsh.cmd"))
                        .is_ok_and(|s| s.contains("dsh-desktop-host") && s.contains("cli.js"))
                {
                    return Some(exe);
                }
            }
        }
    }
    None
}
fn harness_home(cwd: &Path, isolated: bool) -> Result<PathBuf, String> {
    if isolated {
        return Ok(cwd.join("dsh"));
    }
    let home = env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|d| d.join(".dsh")))
        .ok_or(IO)?;
    if !home.is_absolute() || home.to_string_lossy().starts_with(r"\\") {
        return Err(IO.into());
    }
    Ok(home)
}
fn harness_status(home: &Path, available: &str) -> Result<Value, String> {
    let profile = home.join("profiles/desktop");
    let manifest = crate::window::read(&profile.join("package.json"));
    if manifest["name"] != "dsh-profile-desktop" {
        return Ok(json!({"state":"init","available":available}));
    }
    let name = "kude-deepseek-harness";
    if manifest["dependencies"][name].is_null() {
        return Ok(json!({"state":"absent","available":available}));
    }
    let Ok(v) = version(&profile.join("node_modules").join(name), Host::Harness) else {
        return Ok(json!({"state":"repair","available":available}));
    };
    let enabled = manifest["dsh"]["profile"]["bundles"]
        .as_array()
        .is_some_and(|a| a.iter().any(|id| id == name));
    let state = if !enabled {
        "disabled"
    } else if semver(&v) < semver(available) {
        "update"
    } else {
        "installed"
    };
    Ok(json!({"state":state,"version":v,"available":available}))
}

struct Client {
    host: Host,
    exe: PathBuf,
    cwd: PathBuf,
    isolated: bool,
}
impl Client {
    async fn harness(
        &self,
        source: &Path,
        base: &Path,
        available: &str,
        install: bool,
    ) -> Result<Value, String> {
        let home = harness_home(&self.cwd, self.isolated)?;
        let status = harness_status(&home, available)?;
        if !install
            || !matches!(
                status["state"].as_str(),
                Some("absent" | "update" | "repair")
            )
        {
            return Ok(status);
        }
        // Use a versioned source so a rejected install cannot change a live linked extension.
        directory(base)?;
        let parent = base.join(available);
        let folder = place(source, &parent, self.host)?;
        let link = format!("link:{}", folder.to_str().ok_or(IO)?);
        self.call(&[
            "plugin",
            "--profile",
            "desktop",
            "add",
            &link,
            "--offline",
            "--ignore-scripts",
        ])
        .await
        .map_err(|_| {
            "请先启动一次 Harness 桌面版，再完全退出后重试。也可以从扩展文件夹手动安装。"
        })?;
        let result = harness_status(&home, available)?;
        if result["state"] != "installed" {
            return Err("请在 Harness 中核对 Kude 扩展是否已启用。".into());
        }
        Ok(result)
    }
    async fn call(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        let mut cmd = Command::new(&self.exe);
        if self.host == Host::Harness {
            let home = harness_home(&self.cwd, self.isolated)?;
            cmd.env("DSH_HOME", &home)
                .env("ELECTRON_RUN_AS_NODE", "1")
                .arg("--expose-internals")
                .arg(self.exe.parent().ok_or(IO)?.join(DSH_CLI));
        }
        cmd.current_dir(&self.cwd)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .creation_flags(0x08000000)
            .kill_on_drop(true);
        if self.host == Host::Harness && self.isolated {
            cmd.arg("--store-dir").arg(self.cwd.join("test-store"));
        }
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
        let result = tokio::time::timeout(Duration::from_secs(45), cmd.output())
            .await
            .map_err(|_| "原应用未及时响应，请先检查安装状态。")?
            .map_err(|_| CLI)?;
        if !result.status.success() || result.stdout.len() > 8_388_608 {
            return Err(CLI.into());
        }
        Ok(result.stdout)
    }
    async fn list(&self, market: bool) -> Result<Value, String> {
        let bytes = self
            .call(if market {
                &["plugin", "marketplace", "list", "--json"]
            } else {
                &["plugin", "list", "--json"]
            })
            .await?;
        serde_json::from_slice(&bytes).map_err(|_| CLI.into())
    }
    async fn status(&self, available: &str) -> Result<Value, String> {
        let data = self.list(false).await?;
        let rows = if self.host == Host::Codex {
            &data["installed"]
        } else {
            &data
        };
        let current = rows
            .as_array()
            .ok_or(CLI)?
            .iter()
            .find(|p| p["id"] == KEY || p["pluginId"] == KEY);
        let Some(p) = current else {
            return Ok(json!({"state":"absent","available":available}));
        };
        let v = p["version"].as_str().ok_or(CLI)?;
        let state = if p["enabled"] == false {
            "disabled"
        } else if semver(v).ok_or(CLI)? < semver(available).ok_or(CLI)? {
            "update"
        } else {
            "installed"
        };
        Ok(json!({"state":state,"version":v,"available":available}))
    }
    async fn install(&self, source: &Path, base: &Path, available: &str) -> Result<Value, String> {
        let current = self.status(available).await?;
        if current["state"] == "installed" || current["state"] == "disabled" {
            return Ok(current);
        }
        let market = self.list(true).await?;
        let entries = if self.host == Host::Codex {
            &market["marketplaces"]
        } else {
            &market
        };
        let existing = entries
            .as_array()
            .ok_or(CLI)?
            .iter()
            .find(|e| e["name"] == SOURCE);
        if let Some(entry) = existing {
            let origin = if self.host == Host::Codex {
                entry["root"].as_str()
            } else {
                entry["path"].as_str()
            }
            .ok_or(CONFLICT)?;
            let linked = fs::canonicalize(origin).map_err(|_| CONFLICT)?;
            if linked != fs::canonicalize(base.join(self.host.folder())).map_err(|_| CONFLICT)? {
                return Err(CONFLICT.into());
            }
        }
        let dest = place(source, base, self.host)?;
        if existing.is_none() {
            let path = dest.to_str().ok_or(IO)?;
            let mut args = vec!["plugin", "marketplace", "add", path];
            if self.host == Host::Claude {
                args.extend(["--scope", "user"]);
            }
            self.call(&args).await?;
        }
        if self.host == Host::Codex {
            self.call(&["plugin", "add", KEY]).await?;
        } else {
            let action = if current["state"] == "update" {
                "update"
            } else {
                "install"
            };
            self.call(&["plugin", action, KEY, "--scope", "user"])
                .await?;
        }
        let final_status = self.status(available).await?;
        if final_status["state"] != "installed" && final_status["state"] != "disabled" {
            return Err("请在原应用的插件列表中核对版本，重载后再次检查。".into());
        }
        Ok(final_status)
    }
}

pub async fn handle(paths: Paths, id: &str, op: &str) -> Result<Value, String> {
    let host = Host::parse(id)?;
    let source = paths
        .root
        .join(if paths.app == paths.root {
            "artifacts/dev-extensions"
        } else {
            "resources/extensions"
        })
        .join(host.folder());
    let available = version(&source, host)?;
    let base = paths.home.join("agent-extensions");
    let _guard = LOCK.lock().await;
    if op == "extension-folder" {
        let base = paths.home.join("manual-extensions");
        directory(&base)?;
        let path = place(&source, &base.join(&available), host)?;
        if !crate::smoke() && !crate::native::open(path.to_str().ok_or(IO)?) {
            return Err("未能打开扩展文件夹".into());
        }
        return Ok(json!({"state":"folder","available":available}));
    }
    let Some(exe) = host.executable() else {
        return Ok(json!({"state":"manual","available":available}));
    };
    let isolated = crate::smoke() || cfg!(test);
    if isolated {
        directory(&paths.home.join("codex"))?;
        directory(&paths.home.join("claude"))?;
    }
    let client = Client {
        exe,
        cwd: paths.home,
        host,
        isolated,
    };
    if host == Host::Harness {
        return client
            .harness(&source, &base, &available, op == "extension-install")
            .await;
    }
    match op {
        "extension-check" => client.status(&available).await,
        "extension-install" => client.install(&source, &base, &available).await,
        _ => Err("未知操作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unknown_host_and_unmanaged_destination() {
        assert!(Host::parse("../codex").is_err());
        assert!(Host::parse("config").is_err());
        assert!(semver("0.10.1") > semver("0.9.2"));
        let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let dest = root.join("deepseek-harness");
        fs::create_dir_all(&dest).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"kude-deepseek-harness","version":"1.0.0"}"#,
        )
        .unwrap();
        fs::write(dest.join("keep"), "untouched").unwrap();
        assert_eq!(place(&root, &root, Host::Harness).unwrap_err(), CONFLICT);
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
            node: PathBuf::new(),
            app: PathBuf::new(),
            legacy: PathBuf::new(),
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
                for id in ["deepseek","codex", "claude"] {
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
                let folder = place(
                    &paths.root.join("resources/extensions/deepseek-harness"),
                    &home.join("agent-extensions"),
                    Host::Harness,
                )
                .unwrap();
                assert!(folder.join("sdk/client.mjs").is_file());
            });
        fs::remove_dir_all(&home).unwrap();
    }
}
