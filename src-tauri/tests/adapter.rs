//! Run `npm run build:drivers` first. Exercise the three independent processes without a UI.
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    process::{Command, Stdio},
};

#[test]
fn supplied_adapters_speak_stdio_in_an_empty_profile() {
    let root = std::env::temp_dir().join(format!("kude-process-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let default_target = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("plugins/kude/target");
    let target = option_env!("CARGO_TARGET_DIR")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or(default_target);
    for id in ["codex", "claude", "deepseek"] {
        let path = target.join("release").join(format!("kude-{id}.exe"));
        let mut child = Command::new(path)
            .current_dir(&root)
            .env_clear()
            .env("SystemRoot", std::env::var_os("SystemRoot").unwrap())
            .env("PATH", &root)
            .env("HOME", &root)
            .env("USERPROFILE", &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut writer = child.stdin.take().unwrap();
        let init = json!({"method":"init","protocol":1,"isolated":true,"paths":{"root":root,"home":root,"app":root},"manifest":{"id":id}});
        writeln!(writer, "{init}").unwrap();
        for (key, method) in [(1, "discover"), (2, "unknown"), (3, "discover")] {
            writeln!(
                writer,
                "{}",
                json!({"method":method,"params":{"ids":null},"key":key})
            )
            .unwrap();
        }
        drop(writer);
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let frames = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(frames.len(), 3);
        for i in [0, 2] {
            assert_eq!(frames[i], json!({"key":i+1,"ok":true,"result":[]}), "{id}");
        }
        assert_eq!(frames[1]["ok"], false);
    }
    fs::remove_dir_all(root).unwrap();
}
