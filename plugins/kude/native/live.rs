//! Manual pairing may observe an existing session. Never spawn or resume a conversation.
#[cfg(host = "codex")]
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{env, time::Duration};
#[cfg(host = "codex")]
use std::{
    path::{Path, PathBuf},
    process::Stdio,
};
#[cfg(host = "codex")]
use tokio::process::Command;
use tokio::time::timeout;
#[cfg(host = "claude")]
use tokio::{io::AsyncWriteExt, net::windows::named_pipe::ClientOptions};

#[cfg(host = "codex")]
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};
#[cfg(host = "codex")]
use windows::Win32::{
    Foundation::CloseHandle,
    System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
};

pub(super) enum Live {
    #[cfg(host = "codex")]
    Codex(PathBuf, String, Option<String>),
    #[cfg(host = "claude")]
    Claude(String, String),
}

#[cfg(host = "codex")]
fn local(p: &Path) -> bool {
    p.is_absolute()
        && matches!(p.components().next(),Some(std::path::Component::Prefix(d)) if matches!(d.kind(),std::path::Prefix::Disk(_)))
        && p.file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("codex.exe"))
}
#[cfg(host = "codex")]
fn parent_alive(text: &str) -> bool {
    let Ok(pid) = text.parse::<u32>() else {
        return false;
    };
    if pid == 0 || pid > i32::MAX as u32 || pid.to_string() != text {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(h) => {
                let mut code = 0;
                let running = GetExitCodeProcess(h, &mut code).is_ok() && code == 259;
                let _ = CloseHandle(h);
                running
            }
            Err(e) => e.code().0 as u32 == 0x80070005,
        }
    }
}
#[cfg(host = "codex")]
fn loopback(address: &str) -> bool {
    address.strip_prefix("ws://127.0.0.1:").is_some_and(|v| {
        v.parse::<u16>()
            .is_ok_and(|port| port != 0 && v == port.to_string())
    })
}
#[cfg(host = "codex")]
pub(crate) async fn loaded(address: &str, id: &str) -> Option<()> {
    if !loopback(address) {
        return None;
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(1024 * 1024))
        .max_frame_size(Some(1024 * 1024));
    let (mut socket, _) = connect_async_with_config(address, Some(config), false)
        .await
        .ok()?;
    let mut query = json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"kude_live_probe","version":"1"}}});
    for seq in 1..=17 {
        socket
            .send(Message::Text(query.to_string().into()))
            .await
            .ok()?;
        let result = loop {
            let msg = socket.next().await?.ok()?;
            if msg.is_close() {
                return None;
            }
            if !msg.is_text() && !msg.is_binary() {
                continue;
            }
            let mut data: Value = serde_json::from_slice(&msg.into_data()).ok()?;
            if data["id"] == seq && data.get("method").is_none() {
                break data.get_mut("result")?.take();
            }
        };
        if result.is_null() {
            return None;
        }
        query = json!({"id":seq+1,"method":"thread/loaded/list","params":{"limit":100}});
        if seq == 1 {
            socket
                .send(Message::Text(
                    json!({"method":"initialized","params":{}})
                        .to_string()
                        .into(),
                ))
                .await
                .ok()?;
        } else {
            if result["data"].as_array()?.iter().any(|x| x == id) {
                return Some(());
            }
            let cursor = result["nextCursor"].as_str().filter(|s| !s.is_empty())?;
            query["params"]["cursor"] = json!(cursor);
        }
    }
    None
}
impl Live {
    pub(super) async fn detect(host: &str, id: &str) -> Option<Self> {
        #[cfg(host = "claude")]
        let _ = id;
        match host {
            #[cfg(host = "claude")]
            "Claude Code" => {
                let path = env::var("CLAUDE_CODE_MESSAGING_SOCKET").ok()?;
                let token = env::var("CLAUDE_CODE_MESSAGING_TOKEN").ok()?;
                let suffix = path.to_ascii_lowercase();
                let suffix = suffix.strip_prefix(r"\\.\pipe\local\cc-msg-")?;
                if suffix.len() != 32
                    || !suffix.bytes().all(|x| x.is_ascii_hexdigit())
                    || token.is_empty()
                    || token.len() > 1024
                    || token.chars().any(|c| c.is_whitespace() || c.is_control())
                {
                    return None;
                }
                ClientOptions::new().open(&path).ok()?;
                Some(Self::Claude(path, token))
            }
            #[cfg(host = "codex")]
            "Codex" => {
                let parent = env::var("CODEX_MCP_PARENT_PID").ok();
                if parent.as_deref().is_some_and(|p| !parent_alive(p)) {
                    return None;
                }
                let cli = env::var_os("CODEX_APP_RUNTIME_CLI_PATH")
                    .map(PathBuf::from)
                    .filter(|p| local(p));
                let remote = env::var("TANDEM_CODEX_APP_SERVER")
                    .ok()
                    .filter(|s| !s.is_empty());
                if remote.is_none() && (cli.is_none() || parent.is_none()) {
                    return None;
                }
                let program = cli.or_else(|| {
                    env::split_paths(&env::var_os("PATH")?)
                        .map(|p| p.join("codex.exe"))
                        .find(|p| local(p) && p.is_file())
                })?;
                if !program.is_file() {
                    return None;
                }
                if let Some(url) = &remote {
                    timeout(Duration::from_secs(3), loaded(url, id))
                        .await
                        .ok()??;
                }
                Some(Self::Codex(program, id.to_owned(), remote))
            }
            _ => None,
        }
    }
    pub(super) fn mode(&self) -> &'static str {
        match self {
            #[cfg(host = "claude")]
            Self::Claude(..) => "pipe",
            #[cfg(host = "codex")]
            Self::Codex(_, _, None) => "queue",
            #[cfg(host = "codex")]
            Self::Codex(_, _, Some(_)) => "loaded",
        }
    }
    pub(super) async fn send(self, ticket: &Value) -> bool {
        let suffix = match ticket["noticeId"].as_str() {
            Some(id) if uuid::Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id) => {
                format!(" --noticeId {id}")
            }
            _ if ticket["noticeId"].is_null() => String::new(),
            _ => return false,
        };
        let text = format!(
            "Kude 本机收信提醒。请使用已配对的本机命令前缀执行 receive{suffix}。结果为空就停止。{}",
            instructions(ticket)
        );
        match self {
            #[cfg(host = "claude")]
            Self::Claude(path, token) => {
                let Ok(mut pipe) = ClientOptions::new().open(&path) else {
                    return false;
                };
                let auth = json!({"type":"auth","token":token});
                let message = json!({"type":"user","message":{"role":"user","content":text}});
                matches!(
                    timeout(
                        Duration::from_secs(3),
                        pipe.write_all(format!("{auth}\n{message}\n").as_bytes())
                    )
                    .await,
                    Ok(Ok(()))
                )
            }
            #[cfg(host = "codex")]
            Self::Codex(program, id, remote) => {
                let mut cmd = Command::new(program);
                cmd.args(["queue", "--thread", &id, "--message", &text])
                    .env_clear()
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(0x08000000)
                    .kill_on_drop(true);
                for key in [
                    "PATH",
                    "PATHEXT",
                    "COMSPEC",
                    "SYSTEMROOT",
                    "WINDIR",
                    "SYSTEMDRIVE",
                    "OS",
                    "HOME",
                    "USERPROFILE",
                    "LOCALAPPDATA",
                    "APPDATA",
                    "TMPDIR",
                    "TEMP",
                    "TMP",
                    "CODEX_HOME",
                    "LANG",
                    "LC_ALL",
                    "HTTP_PROXY",
                    "HTTPS_PROXY",
                    "NO_PROXY",
                ] {
                    if let Some(value) = env::var_os(key) {
                        cmd.env(key, value);
                    }
                }
                if let Some(url) = remote {
                    if !matches!(
                        timeout(Duration::from_secs(3), loaded(&url, &id)).await,
                        Ok(Some(()))
                    ) {
                        return false;
                    }
                    cmd.args(["--remote", &url]);
                } else if !env::var("CODEX_MCP_PARENT_PID").is_ok_and(|p| parent_alive(&p)) {
                    return false;
                }
                matches!(timeout(Duration::from_millis(8500),cmd.status()).await,Ok(Ok(status)) if status.success())
            }
        }
    }
}
use crate::instructions;

#[cfg(host = "codex")]
#[test]
fn strict_target() {
    assert!(loopback("ws://127.0.0.1:12345"));
    for bad in [
        "ws://127.0.0.1:3000/path",
        "ws://127.0.0.1:0",
        "ws://localhost:3000",
        "ws://127.0.0.1:65536",
    ] {
        assert!(!loopback(bad))
    }
    assert!(!local(Path::new(r"\\share\codex.exe")));
    assert!(!local(Path::new("codex.exe")));
}

#[cfg(host = "codex")]
#[tokio::test]
async fn probe_only_lists_loaded_threads_and_follows_cursor() {
    use tokio::net::TcpListener;
    for present in [true, false] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = format!("ws://{}", listener.local_addr().unwrap());
        let host = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            for (method, id) in [
                ("initialize", 1),
                ("initialized", 0),
                ("thread/loaded/list", 2),
                ("thread/loaded/list", 3),
            ] {
                let bytes = socket.next().await.unwrap().unwrap().into_data();
                let request: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(request["method"], method);
                if id == 0 {
                    continue;
                }
                assert_eq!(request["id"], id);
                let result = match id {
                    1 => json!({}),
                    2 => json!({"data":["other"],"nextCursor":"page2"}),
                    _ => {
                        assert_eq!(request["params"]["cursor"], "page2");
                        json!({"data":if present {vec!["target"]}else{vec![]}})
                    }
                };
                socket
                    .send(Message::Text(
                        json!({"id":id,"result":result}).to_string().into(),
                    ))
                    .await
                    .unwrap();
            }
        });
        assert_eq!(
            timeout(Duration::from_secs(4), loaded(&address, "target"))
                .await
                .unwrap()
                .is_some(),
            present
        );
        host.await.unwrap();
    }
}
