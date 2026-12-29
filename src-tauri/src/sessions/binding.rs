//! Native stdio grants are kept outside prompt text and shell history.
use super::*;
use std::{os::windows::fs::MetadataExt, path::Path};
const IO: &str = "无法创建本机接入配置";

fn ensure_dir(path: &Path) -> Result<(), String> {
    if let Err(e) = fs::create_dir(path) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(IO.into());
        }
    }
    require(
        fs::symlink_metadata(path).is_ok_and(|s| s.is_dir() && s.file_attributes() & 0x400 == 0),
        IO,
    )
}
fn write(path: &Path, text: &str) -> Result<(), String> {
    let dir = path.parent().ok_or(IO)?;
    let temp = dir.join(format!(".{}.tmp", guid()));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|_| IO)?;
    let cleanup = Descriptor(temp);
    f.write_all(text.as_bytes()).map_err(|_| IO)?;
    drop(f);
    fs::rename(&cleanup.0, path).map_err(|_| IO)?;
    Ok(())
}
fn normal(path: &Path) -> Result<String, String> {
    let s = path.to_str().ok_or(IO)?.replace('\\', "/");
    require(!s.chars().any(control), IO)?;
    Ok(s)
}
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
fn toml(s: &str) -> String {
    if s.contains('\'') {
        json!(s).to_string()
    } else {
        quote(s)
    }
}
fn escape(s: &str) -> String {
    format!(
        "\"{}\"",
        s.replace('\x60', "\x60\x60")
            .replace('$', "\x60$")
            .replace('"', "\x60\"")
    )
}

pub fn binding(c: &Core, pid: &str, a: &Value) -> Reply {
    let p = c.projects.get(pid).ok_or(STALE)?;
    require(
        !c.revoked(pid) && p["connectionReplaced"] != true && valid_mcp(p, a),
        "插件不提供 MCP 接入",
    )?;
    let id = name(&a["id"]);
    let generation = a["generation"].as_str().unwrap_or("initial");
    require(
        uuid(id) && (generation == "initial" || uuid(generation)) && a["key"].is_string(),
        IO,
    )?;
    let mut dir = c.paths.home.clone();
    for part in ["bindings", id, generation] {
        dir.push(part);
        ensure_dir(&dir)?
    }
    let grant = dir.join("grant.json");
    write(&grant,&json!({"projectId":pid,"agentId":id,"key":a["key"],"endpoint":c.paths.home.join("endpoint.json")}).to_string())?;
    let exe = normal(&std::env::current_exe().map_err(|_| IO)?)?;
    let path = normal(&grant)?;
    let config_path = dir.join("mcp.json");
    let mut config = json!({"mcpServers":{"kude":{"command":exe,"args":["--mcp-stdio",path]}}});
    let data = serde_json::to_string_pretty(&config).map_err(|_| IO)?;
    write(&config_path, &data)?;
    let cmd = format!("mcp_servers.kude.command={}", toml(&exe));
    let args = format!("mcp_servers.kude.args=['--mcp-stdio',{}]", toml(&path));
    let home = "mcp_servers.kude.env_vars=['CODEX_HOME']";
    let codex = format!(
        "codex -c {} -c {} -c {}",
        escape(&cmd),
        escape(&args),
        escape(home)
    );
    let normal_config = normal(&config_path)?;
    let claude = format!("claude --mcp-config {}", quote(&normal_config));
    let mut v = json!({"config":data,"codex":codex,"claude":claude,"instructions":crate::tools::instructions(),
        "codexArgs":["-c",cmd,"-c",args,"-c",home],"claudeArgs":["--mcp-config",normal_config]});
    if crate::catalog::manual(name(&a["host"]))
        .is_some_and(|p| p["mcpNotice"]["channel"].is_string())
    {
        let live = dir.join("mcp-live.json");
        config["mcpServers"]["kude"]["args"] = json!(["--mcp-stdio", path, "--claude-channel"]);
        let data = serde_json::to_string_pretty(&config).map_err(|_| IO)?;
        write(&live, &data)?;
        v["liveConfig"] = json!(data);
        v["claudeLive"] = json!(format!(
            "claude --mcp-config {} --dangerously-load-development-channels server:kude",
            quote(&normal(&live)?)
        ))
    }
    if a["host"] == "Other" && (a["pluginId"].is_null() || a["pluginId"] == "pi") {
        v["piExtension"] = json!(normal(&c.paths.app.join("gateway/pi.js"))?)
    }
    if let Some((_, until)) = c.sessions.offers.get(&key(pid, id)) {
        v["piUntil"] = json!(until)
    }
    Ok(v)
}
pub(super) fn action(c: &mut Core, op: &str, d: &Value) -> Reply {
    let pid = name(&d["projectId"]);
    let id = name(&d["id"]);
    let a = actor(c, pid, id).ok_or(STALE)?.clone();
    if op == "binding" {
        return binding(c, pid, &a);
    }
    require(
        d.get("participationVersion")
            .is_none_or(|v| *v == version(c, pid, &a)),
        STALE,
    )?;
    let k = key(pid, id);
    c.sessions.offers.remove(&k);
    if d["cancel"] == true {
        return Ok(json!({"until":0}));
    }
    let p = &c.projects[pid];
    require(
        a["host"] == "Other"
            && (a["pluginId"].is_null() || a["pluginId"] == "pi")
            && enabled(p, "pi")
            && a["paused"] != true
            && !array(&a["spaceIds"]).is_empty()
            && !busy(c, pid, id),
        "此身份不可用，请核对连接与空间",
    )?;
    binding(c, pid, &a)?;
    let dir = c.paths.home.join("host-links");
    ensure_dir(&dir)?;
    let dir = dir.join("pi");
    ensure_dir(&dir)?;
    let token = guid();
    let path = dir.join(format!("{token}.json"));
    let until = now() + 300000;
    let label = format!("{} / {}", clean(&p["name"], 100), clean(&a["name"], 100));
    let data = json!({"version":1,"token":token,"until":until,"id":id,"generation":a["generation"].as_str().unwrap_or("initial"),"label":label});
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|_| IO)?;
    let file = Descriptor(path);
    out.write_all(data.to_string().as_bytes()).map_err(|_| IO)?;
    c.sessions.offers.insert(k, (file, until));
    Ok(json!({"until":until}))
}
