use std::{
    env,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

pub fn is_lite(root: &Path) -> bool {
    root.join("resources/runtime/system-node").is_file()
}

// Never resolve an executable relative to a project, shortcut or current directory.
fn candidate(dir: &Path) -> Option<PathBuf> {
    if !dir.is_absolute() || dir.as_os_str().to_string_lossy().starts_with(r"\\") {
        return None;
    }
    let node = dir.join("node.exe");
    node.is_file().then_some(node)
}

fn compatible(node: &Path) -> bool {
    let Ok(mut child) = Command::new(node)
        .current_dir(node.parent().unwrap())
        .args(["--no-warnings", "-e", "if (+process.versions.node.split('.')[0] < 24) process.exit(1); new (require('node:sqlite').DatabaseSync)(':memory:').close()"])
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_USE_ENV_PROXY")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()
    else { return false };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if start.elapsed() < Duration::from_secs(4) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

pub fn system_node() -> Result<PathBuf, String> {
    let path = env::var_os("PATH").unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    env::split_paths(&path)
        .filter_map(|dir| candidate(&dir))
        .filter(|node| seen.insert(node.clone()))
        .find(|node| compatible(node))
        .ok_or_else(|| "精简版需要 Node.js 24 或更高版本。请将它加入 PATH 后重新打开 Kude，或使用完整版安装程序。".into())
}

#[test]
fn rejects_implicit_directories() {
    for path in ["", ".", "../bin", r"C:relative", r"\\server\bin"] {
        assert!(candidate(Path::new(path)).is_none());
    }
}
