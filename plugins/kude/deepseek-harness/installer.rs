const FOLDER: &str = "deepseek-harness";
const MANIFEST_PATH: &str = "package.json";
const PACKAGE_NAME: &str = "kude-deepseek-harness";
const FILES: &[&str] = &[
    "index.mjs",
    "package.json",
    "README.md",
    "sdk/host.mjs",
    "sdk/client.mjs",
    "cordis.patch.yml",
    "icon.svg",
];
const DSH_CLI: &str =
    "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js";
fn executable() -> Option<PathBuf> {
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
    let manifest = crate::read(&profile.join("package.json"));
    if manifest["name"] != "dsh-profile-desktop" {
        return Ok(json!({"state":"init","available":available}));
    }
    let name = "kude-deepseek-harness";
    if manifest["dependencies"][name].is_null() {
        return Ok(json!({"state":"absent","available":available}));
    }
    let Ok(v) = version(&profile.join("node_modules").join(name), Host) else {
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

impl Client {
    async fn manage(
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
    fn configure(&self, cmd: &mut Command) -> Result<(), String> {
        {
            let home = harness_home(&self.cwd, self.isolated)?;
            cmd.env("DSH_HOME", &home)
                .env("ELECTRON_RUN_AS_NODE", "1")
                .arg("--expose-internals")
                .arg(self.exe.parent().ok_or(IO)?.join(DSH_CLI));
        }
        Ok(())
    }
}
