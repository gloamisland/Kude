//! Registered SDK transport. Only Rust sees the host's loopback port and secret.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpStream},
    os::windows::fs::MetadataExt,
    path::Path,
    time::{Duration, Instant},
};

fn plain(path: &Path, dir: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|s| {
        s.file_attributes() & 0x400 == 0
            && if dir {
                s.is_dir()
            } else {
                s.is_file() && s.len() <= 16384
            }
    })
}
fn filename(id: &str) -> String {
    format!("{:x}.json", Sha256::digest(id))
}
fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn live(pid: u32) -> bool {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut status = 0;
        let ok = GetExitCodeProcess(h, &mut status).is_ok() && status == 259;
        let _ = CloseHandle(h);
        ok
    }
}
fn line(s: &mut BufReader<TcpStream>, end: Instant) -> Option<String> {
    let mut out = String::new();
    loop {
        s.get_ref()
            .set_read_timeout(Some(end.checked_duration_since(Instant::now())?))
            .ok()?;
        let chunk = s.fill_buf().ok()?;
        if chunk.is_empty() || out.len() + chunk.len() > 128 {
            return None;
        }
        out.push_str(std::str::from_utf8(chunk).ok()?);
        let n = chunk.len();
        s.consume(n);
        if out.contains('\n') {
            return out.strip_suffix('\n').map(String::from);
        }
    }
}
fn exchange(plugin: &str, r: &Value, body: Option<&str>) -> Option<()> {
    let token = r["token"].as_str()?;
    if token.len() != 43 || B64.decode(token).ok()?.len() != 32 {
        return None;
    }
    let port = u16::try_from(r["port"].as_u64()?).ok()?;
    if port == 0 {
        return None;
    }
    let limit = Duration::from_millis(if body.is_some() { 5400 } else { 500 });
    let end = Instant::now() + limit;
    let mut socket = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), limit).ok()?;
    socket.set_write_timeout(Some(limit)).ok()?;
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).ok()?;
    let peer = B64.encode(bytes);
    writeln!(socket, "{peer}").ok()?;
    let mut s = BufReader::new(socket);
    let response = line(&mut s, end)?;
    let (nonce, proof) = response.split_once(' ')?;
    if nonce.len() != 43 || B64.decode(nonce).ok()?.len() != 32 {
        return None;
    }
    let mac = |kind: &str, text: &str| {
        let mut h = Hmac::<Sha256>::new_from_slice(token.as_bytes()).unwrap();
        h.update(
            json!([kind, plugin, r["id"], peer, nonce, text])
                .to_string()
                .as_bytes(),
        );
        h
    };
    mac("host", "")
        .verify_slice(&B64.decode(proof).ok()?)
        .ok()?;
    if let Some(text) = body {
        let proof = B64.encode(mac("notice", text).finalize().into_bytes());
        writeln!(s.get_mut(), "{}", json!({"text":text,"proof":proof})).ok()?;
        if line(&mut s, end)? != "ok" {
            return None;
        }
    }
    Some(())
}
fn record(dir: &Path, file: &str) -> Option<Value> {
    let path = dir.join(file);
    if !plain(&path, false) {
        return None;
    }
    let mut buf = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(16385)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() > 16384 {
        return None;
    }
    let r: Value = serde_json::from_slice(&buf).ok()?;
    let id = r["id"].as_str()?;
    if !valid_id(id) || filename(id) != file || !live(u32::try_from(r["pid"].as_u64()?).ok()?) {
        return None;
    }
    Some(r)
}
fn generation(r: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(json!([r["token"], r["pid"], r["port"]]).to_string())
    )
}
pub fn dispatch(profile: &std::path::Path, p: &Value) -> Result<Value, String> {
    let plugin = p["plugin"]
        .as_str()
        .filter(|x| {
            (2..=40).contains(&x.len())
                && x.as_bytes()[0].is_ascii_lowercase()
                && x.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        .ok_or("插件标识无效")?;
    // Smoke fixtures must not discover, probe or deliver to the user's live extensions.
    let home = if crate::smoke() || cfg!(test) {
        Some(profile.to_path_buf())
    } else {
        dirs::home_dir()
    };
    let base = home.ok_or("用户目录不可用")?.join(".kude");
    let root = base.join("sessions");
    let dir = root.join(plugin);
    let delivery = p["op"] == "deliver";
    let offline = "会话已变化，请重新选择";
    if ![&base, &root, &dir].into_iter().all(|d| plain(d, true)) {
        return if delivery {
            Err(offline.into())
        } else {
            Ok(json!([]))
        };
    }
    if delivery {
        let id = p["id"].as_str().filter(|v| valid_id(v)).ok_or(offline)?;
        let r = record(&dir, &filename(id)).ok_or(offline)?;
        if p["generation"] != generation(&r) {
            return Err(offline.into());
        }
        let packet = p["packet"]
            .as_str()
            .filter(|b| !b.is_empty() && b.len() <= 16384)
            .ok_or("无效的通知")?;
        exchange(plugin, &r, Some(packet)).ok_or(offline)?;
        return Ok(Value::Null);
    }
    let files: Vec<String> = if let Some(ids) = p["ids"].as_array() {
        ids.iter()
            .filter_map(Value::as_str)
            .filter(|v| valid_id(v))
            .take(512)
            .map(filename)
            .collect()
    } else {
        fs::read_dir(&dir)
            .map_err(|_| "无法读取会话登记")?
            .flatten()
            .filter_map(|f| f.file_name().into_string().ok())
            .filter(|n| {
                n.len() == 69
                    && n.ends_with(".json")
                    && n.as_bytes()[..64].iter().all(u8::is_ascii_hexdigit)
            })
            .take(512)
            .collect()
    };
    let mut result = vec![];
    for batch in files.chunks(16) {
        std::thread::scope(|scope| {
            let mut jobs = vec![];
            for name in batch {
                let Some(r) = record(&dir, name) else {
                    continue;
                };
                jobs.push(scope.spawn(move||{
 exchange(plugin,&r,None)?;
 Some(json!({"id":r["id"],"title":r["title"].as_str(),"notificationMode":r["notificationMode"].as_str().filter(|v| matches!(*v,"silentHandshake"|"channel")),"cwd":r["cwd"].as_str(),"updatedAt":r["updatedAt"].as_u64(),"available":true,"generation":generation(&r)}))
 }))
            }
            for job in jobs {
                if let Ok(Some(entry)) = job.join() {
                    result.push(entry)
                }
            }
        })
    }
    Ok(Value::Array(result))
}
