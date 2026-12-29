use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    os::windows::process::CommandExt,
    time::{Duration, Instant},
};
type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;
// Only callable by compiled desktop code. User inputs are arguments, never a shell command.
pub fn io_task(kind: &str, p: &Value) -> Result<Value, String> {
    #[cfg(host = "codex")]
    if kind == "loadedThread" {
        let thread = p["thread"].as_str().ok_or("thread")?;
        let address = p["address"].as_str().ok_or("address")?;
        return Ok(json!(crate::block_on(async {
            matches!(
                tokio::time::timeout(Duration::from_secs(3), crate::live::loaded(address, thread))
                    .await,
                Ok(Some(()))
            )
        })));
    }
    if kind == "pipe" {
        let path = p["path"].as_str().ok_or("pipe")?;
        let key = path.strip_prefix(r"\\.\pipe\LOCAL\cc-msg-").ok_or("pipe")?;
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("pipe".into());
        }
        return crate::block_on(async {
            tokio::time::timeout(Duration::from_millis(1800), async {
                use tokio::io::AsyncWriteExt;
                let mut pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
                if let Some(text) = p["body"].as_str() {
                    pipe.write_all(text.as_bytes()).await?
                }
                Ok::<_, io::Error>(Value::Null)
            })
            .await
            .map_err(|_| "pipe timeout".to_string())?
            .map_err(|_| "pipe unavailable".to_string())
        });
    }
    let execute = || -> ResultBox<Value> {
        use std::process::{Command, Stdio};
        let bin = p["bin"].as_str().ok_or("missing executable")?;
        let opts = &p["opts"];
        let mut cmd = Command::new(bin);
        for a in p["args"].as_array().ok_or("missing arguments")? {
            cmd.arg(a.as_str().ok_or("invalid argument")?);
        }
        if let Some(cwd) = opts["cwd"].as_str() {
            cmd.current_dir(cwd);
        }
        if let Some(vars) = opts["env"].as_object() {
            cmd.env_clear();
            for (k, v) in vars {
                if let Some(s) = v.as_str() {
                    cmd.env(k, s);
                }
            }
        }
        for k in [
            "NODE_OPTIONS",
            "NODE_PATH",
            "ELECTRON_RUN_AS_NODE",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        ] {
            cmd.env_remove(k);
        }
        let input = p["input"]
            .as_str()
            .map(|s| STANDARD.decode(s))
            .transpose()?;
        let mut child = cmd
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut stdin = child.stdin.take().unwrap();
        std::thread::spawn(move || {
            if let Some(body) = input {
                let _ = stdin.write_all(&body);
            }
        });
        let limit = opts["maxBuffer"]
            .as_u64()
            .unwrap_or(1024 * 1024)
            .min(32 * 1024 * 1024);
        let drain = move |stream: Box<dyn Read + Send>| {
            std::thread::spawn(move || {
                let mut out = vec![];
                stream.take(limit + 1).read_to_end(&mut out)?;
                if out.len() > limit as usize {
                    return Err(io::Error::other("output limit"));
                }
                Ok(STANDARD.encode(out))
            })
        };
        let stdout = drain(Box::new(child.stdout.take().unwrap()));
        let stderr = drain(Box::new(child.stderr.take().unwrap()));
        let start = Instant::now();
        let timeout =
            Duration::from_millis(opts["timeout"].as_u64().unwrap_or(30000).clamp(1, 90000));
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(
                    json!({"code":status.code().unwrap_or(-1),"stdout":stdout.join().map_err(|_|"stdout")??,"stderr":stderr.join().map_err(|_|"stderr")??}),
                );
            }
            if start.elapsed() > timeout {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timeout".into());
            }
            std::thread::sleep(Duration::from_millis(8))
        }
    };
    execute().map_err(|_| "命令不可用".to_string())
}
