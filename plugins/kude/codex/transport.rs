pub(crate) fn codex_program() -> Option<PathBuf> {
    let valid = |p: &Path| {
        local(p)
            && p.file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case("codex.exe"))
            && p.is_file()
    };
    if let Some(path) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH")
        .map(PathBuf::from)
        .filter(|p| valid(p))
    {
        return Some(path);
    }
    if let Some(path) = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| local(p))
        .flat_map(|p| [
            p.join("codex.exe"),
            p.join("node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe"),
        ])
        .find(|p| valid(p))
    {
        return Some(path);
    }
    // Desktop installations of Codex do not necessarily publish their CLI on PATH.
    let root = PathBuf::from(env::var_os("SystemRoot")?);
    if !local(&root) {
        return None;
    }
    let bin = root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output=io_task("command",&json!({"bin":bin,"args":["-NoLogo","-NoProfile","-NonInteractive","-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process -Name codex -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique"],
        "opts":{"timeout":2500,"maxBuffer":32768}})).ok()?;
    let bytes = STANDARD.decode(name(&output["stdout"])).ok()?;
    let path=regex::Regex::new(r"(?i)^[a-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[a-z0-9_.]+__2p2nqsd0c76g0\\app\\resources\\codex\.exe$").ok()?;
    std::str::from_utf8(&bytes)
        .ok()?
        .trim_start_matches('\u{feff}')
        .lines()
        .filter(|s| path.is_match(s))
        .map(PathBuf::from)
        .find(|p| valid(p))
}
// This is a route preference, never proof of a live connection. A freshly
// enabled extension may not start until the first tool call in this thread.
fn enabled_in_home(dir: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    let Ok(file) = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(dir.join("config.toml"))
    else {
        return false;
    };
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0 && m.len() <= 1_048_576)
    {
        return false;
    }
    let mut s = String::new();
    if file.take(1_048_577).read_to_string(&mut s).is_err() || s.len() > 1_048_576 {
        return false;
    }
    // Ignore unrelated settings, including command templates and comments.
    s.parse::<toml::Table>().ok().is_some_and(|config| {
        config
            .get("plugins")
            .and_then(|v| v.get("kude@kude-local"))
            .and_then(|v| v.get("enabled"))
            .and_then(toml::Value::as_bool)
            == Some(true)
    })
}
#[test]
fn only_an_enabled_kude_plugin_prefers_inbox() {
    let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&root).unwrap();
    let config = root.join("config.toml");
    assert!(!enabled_in_home(&root));
    for (input, expected) in [
        ("[plugins.'kude@kude-local']\nenabled=true", true),
        ("[plugins.'kude@kude-local']\nenabled=false", false),
        ("[plugins.'other@kude-local']\nenabled=true", false),
        ("# [plugins.'kude@kude-local']\nenabled=true", false),
        ("[plugins.'kude@kude-local']\ninvalid", false),
    ] {
        fs::write(&config, input).unwrap();
        assert_eq!(enabled_in_home(&root), expected);
    }
    fs::remove_file(&config).unwrap();
    fs::remove_dir(root).unwrap();
}
fn wants_inbox(profile: &Path, codex: &Path) -> bool {
    running(profile, codex) || enabled_in_home(codex)
}
fn running(profile: &Path, codex: &Path) -> bool {
    let dir = if crate::smoke() || cfg!(test) {
        profile.to_owned()
    } else {
        let Some(p) = dirs::home_dir() else {
            return false;
        };
        p
    }
    .join(".kude")
    .join("codex-active");
    folder(&dir)
        && fs::read_dir(&dir).into_iter().flatten().flatten().any(|f| {
            let Some(pid) = f.file_name().to_str().and_then(filename_pid) else {
                return false;
            };
            read(&f.path(), 8192).is_some_and(|(v, _)| v["pid"] == pid && v["home"] == json!(codex))
        })
}
fn codex(profile: &Path, ids: &Value) -> Result<Vec<Value>, String> {
    let Some(dir) = home(profile, "CODEX_HOME", ".codex") else {
        return Ok(vec![]);
    };
    if (cfg!(test) || crate::smoke())
        && env::var_os("CODEX_HOME").map(PathBuf::from).as_ref() != Some(&dir)
    {
        return Ok(vec![]);
    }
    let rows = crate::agent::discover(&json!({"driver":"codex","ids":ids}))?;
    let mut rows = array(&rows).to_vec();
    if rows.is_empty() {
        return Ok(rows);
    }
    let program = codex_program();
    let address = env::var("TANDEM_CODEX_APP_SERVER").unwrap_or_default();
    for row in &mut rows {
        let ok = program.is_some()
            && (address.is_empty()
                || io_task(
                    "loadedThread",
                    &json!({"address":address,"thread":row["id"]}),
                )
                .is_ok_and(|v| v == true));
        row["available"] = json!(ok);
        row["detail"] = json!(if program.is_none() {
            "未找到 Codex 命令行"
        } else if !ok {
            "指定的 Codex 实例未加载此会话"
        } else {
            "原线程队列"
        });
        row["route"] = json!({"program":program,"home":dir,"address":address});
    }
    Ok(rows)
}
