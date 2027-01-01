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
    request(plugin, r, body, false).map(|_| ())
}
fn request(plugin: &str, r: &Value, body: Option<&str>, catalog: bool) -> Option<Vec<Value>> {
    let token = r["token"].as_str()?;
    if token.len() != 43 || B64.decode(token).ok()?.len() != 32 {
        return None;
    }
    let port = u16::try_from(r["port"].as_u64()?).ok()?;
    if port == 0 {
        return None;
    }
    let limit = Duration::from_millis(if catalog {
        3000
    } else if body.is_some() {
        5400
    } else {
        500
    });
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
        if catalog {
            // Keep the existing handshake. Only a dedicated catalog listener
            // can respond with a list. Bound the entire UTF-8 payload.
            let mut data = Vec::new();
            loop {
                s.get_ref()
                    .set_read_timeout(Some(end.checked_duration_since(Instant::now())?))
                    .ok()?;
                let bytes = s.fill_buf().ok()?;
                let size = bytes.len();
                if size == 0 || data.len() + size > 4 * 1024 * 1024 + 1 {
                    return None;
                }
                data.extend_from_slice(bytes);
                s.consume(size);
                if data.ends_with(b"\n") {
                    let entries: Vec<Value> = serde_json::from_slice(&data).ok()?;
                    return (entries.len() <= 4096).then_some(entries);
                }
            }
        }
        if line(&mut s, end)? != "ok" {
            return None;
        }
    }
    Some(Vec::new())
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
fn resume_record(dir: &Path, catalog: &Value) -> Option<Value> {
    let root = dir.join(".resume");
    if !plain(&root, true) {
        return None;
    }
    let r = record(&root, &filename(catalog["id"].as_str()?))?;
    (r["pid"] == catalog["pid"] && r["token"] != catalog["token"]).then_some(r)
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
    let resume = p["op"] == "resume";
    let offline = "会话已变化，请重新选择";
    if ![&base, &root, &dir].into_iter().all(|d| plain(d, true)) {
        return if delivery || resume {
            Err(offline.into())
        } else {
            Ok(json!([]))
        };
    }
    if resume {
        let id = p["id"].as_str().filter(|s| valid_id(s)).ok_or(offline)?;
        let expected = p["resumeKey"]
            .as_str()
            .filter(|key| key.len() == 64)
            .ok_or(offline)?;
        let catalog = dir.join(".catalog");
        if !plain(&catalog, true) || record(&dir, &filename(id)).is_some() {
            return Err(offline.into());
        }
        let provider = fs::read_dir(&catalog)
            .map_err(|_| offline)?
            .flatten()
            .filter_map(|f| record(&catalog, f.file_name().to_str()?))
            .take(16)
            .filter_map(|r| resume_record(&dir, &r))
            .find(|r| generation(r) == expected)
            .ok_or(offline)?;
        exchange(plugin, &provider, Some(&format!("resume-v1:{id}")))
            .ok_or("未确认会话已打开，请刷新列表")?;
        return Ok(json!(true));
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
    let mut sources = std::collections::HashMap::new();
    for batch in files.chunks(16) {
        std::thread::scope(|scope| {
            let mut jobs = vec![];
            for name in batch {
                let Some(r) = record(&dir, name) else {
                    continue;
                };
                jobs.push(scope.spawn(move || {
                    exchange(plugin, &r, None)?;
                    let mode = r["notificationMode"]
                        .as_str()
                        .filter(|v| matches!(*v, "silentHandshake" | "channel"));
                    let entry = json!({
                        "id":r["id"],"title":r["title"].as_str(),"notificationMode":mode,
                        "cwd":r["cwd"].as_str(),"updatedAt":r["updatedAt"].as_u64(),
                        "available":true,"generation":generation(&r)
                    });
                    Some((r["pid"].clone(), entry))
                }))
            }
            for job in jobs {
                if let Ok(Some((pid, entry))) = job.join() {
                    sources.insert(entry["id"].as_str().unwrap_or_default().to_owned(), pid);
                    result.push(entry)
                }
            }
        })
    }
    if p["ids"].is_null() || p["includeCatalog"] == true {
        let catalog = dir.join(".catalog");
        if plain(&catalog, true) {
            let mut offers = std::collections::HashMap::<String, Option<String>>::new();
            let records = fs::read_dir(&catalog)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|f| record(&catalog, f.file_name().to_str()?))
                .take(16);
            std::thread::scope(|scope| {
                let jobs = records
                    .map(|r| {
                        scope.spawn(move || {
                            let rows = request(plugin, &r, Some("catalog-v1"), true)?;
                            Some((r, rows))
                        })
                    })
                    .collect::<Vec<_>>();
                for job in jobs {
                    if let Ok(Some((record, rows))) = job.join() {
                        let provider = resume_record(&dir, &record).map(|r| generation(&r));
                        for row in &rows {
                            if let Some(id) = row["id"].as_str().filter(|s| valid_id(s)) {
                                let key = if row["canResume"] == true {
                                    provider.clone()
                                } else {
                                    None
                                };
                                // Ambiguous ids cannot select a profile safely.
                                offers
                                    .entry(id.to_owned())
                                    .and_modify(|v| *v = None)
                                    .or_insert(key);
                            }
                        }
                        merge_catalog(&mut result, &sources, &record["pid"], rows);
                    }
                }
            });
            for row in result.iter_mut().filter(|r| r["history"] == true) {
                if let Some(Some(key)) = row["id"].as_str().and_then(|id| offers.get(id)) {
                    row["resumeKey"] = json!(key);
                }
            }
        }
    }
    Ok(Value::Array(result))
}

// Metadata can refine the label on the same host. It cannot change a live
// target, manufacture a delivery handle, or establish a binding.
fn merge_catalog(
    result: &mut Vec<Value>,
    sources: &std::collections::HashMap<String, Value>,
    pid: &Value,
    rows: Vec<Value>,
) {
    let mut lookup = result
        .iter()
        .enumerate()
        .filter_map(|(i, row)| Some((row["id"].as_str()?.to_owned(), i)))
        .collect::<std::collections::HashMap<_, _>>();
    for row in rows {
        let Some(id) = row["id"].as_str().filter(|s| valid_id(s)) else {
            continue;
        };
        let title = row["title"]
            .as_str()
            .filter(|s| s.len() <= 720)
            .unwrap_or_default();
        let updated = row["updatedAt"]
            .as_u64()
            .filter(|t| *t < 8640000000000000)
            .unwrap_or(0);
        if let Some(i) = lookup.get(id) {
            let entry = &mut result[*i];
            if entry["available"] == true && sources.get(id) != Some(pid) {
                continue;
            }
            if entry["available"] == true
                || updated >= entry["updatedAt"].as_u64().unwrap_or_default()
            {
                if !title.is_empty() {
                    entry["title"] = json!(title)
                }
                if updated > 0 {
                    entry["updatedAt"] = json!(updated)
                }
            }
        } else if result.len() < 4608 {
            let cwd = row["cwd"]
                .as_str()
                .filter(|s| s.len() <= 4096)
                .unwrap_or_default();
            lookup.insert(id.to_owned(), result.len());
            result.push(json!({"id":id,"title":title,"cwd":cwd,"updatedAt":updated,"available":false,"history":true,"detail":"请先在对应工具中打开这条历史会话。"}));
        }
    }
}

#[cfg(test)]
#[test]
fn picker_catalog_never_supplies_a_delivery_handle() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let home = std::env::temp_dir().join(format!("kude-catalog-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&home).unwrap();
    struct Host(std::process::Child, std::path::PathBuf);
    impl Drop for Host {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
            let _ = std::fs::remove_dir_all(&self.1);
        }
    }
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .find(|p| p.join("plugins/agents/deepseek-harness").exists())
        .unwrap();
    let node=Command::new("node").current_dir(project)
        .creation_flags(0x08000000)
        .args(["--input-type=module","-e",r#"
          import {start} from './plugins/agents/deepseek-harness/index.mjs'
          const agent={session:{id:'live',header:{id:'live',title:'旧标题'}},ctx:{}}
          const running=[agent]
          await start({
            on(){},agents:{list:()=>running},
            sessionController:{resolveAgent:async id=>{
              if(id!=='old-99') throw Error('unexpected resume')
              running.push({session:{id,header:{id}},ctx:{}})
            }},
            sessionTitle:{get:()=>({title:'现在的标题'})},
            sessionQuery:{listSessions:async()=>Array.from({length:150},(_,i)=>({header:{id:'old-'+i,title:'上周的会话'+i,cwd:'工作区',archived:i===1}}))}
          },process.argv[1])
          console.log('ready')
        "#]).arg(home.join(".kude/sessions")).stdout(Stdio::piped()).spawn().unwrap();
    let mut host = Host(node, home);
    let mut ready = String::new();
    BufReader::new(host.0.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert_eq!(ready.trim(), "ready");
    let items = dispatch(&host.1, &json!({"op":"discover","plugin":"deepseek"})).unwrap();
    let rows = items.as_array().unwrap();
    assert_eq!(rows.len(), 151);
    let picker = dispatch(
        &host.1,
        &json!({"op":"discover","plugin":"deepseek",
        "ids":[],"includeCatalog":true}),
    )
    .unwrap();
    let preview = picker.as_array().unwrap();
    assert!(preview.iter().any(|r| r["id"] == "old-99"));
    assert!(preview
        .iter()
        .all(|r| r["available"] == false && r.get("generation").is_none()));
    let live = rows.iter().find(|r| r["id"] == "live").unwrap();
    assert_eq!(live["title"], "现在的标题");
    assert_eq!(live["available"], true);
    let old = rows.iter().find(|r| r["id"] == "old-99").unwrap();
    assert_eq!(old["title"], "上周的会话99");
    assert_eq!(old["available"], false);
    assert!(old.get("generation").is_none());
    assert!(dispatch(
        &host.1,
        &json!({"op":"deliver","plugin":"deepseek","id":"old-99","packet":"no"})
    )
    .is_err());
    let active = dispatch(
        &host.1,
        &json!({"op":"discover","plugin":"deepseek","ids":["old-99","live"]}),
    )
    .unwrap();
    assert_eq!(active.as_array().unwrap().len(), 1);
    assert!(old["resumeKey"].is_string());
    assert!(rows.iter().find(|r| r["id"] == "old-1").unwrap()["resumeKey"].is_null());
    let resume = |id: &str, key: &Value| {
        dispatch(
            &host.1,
            &json!({"op":"resume","plugin":"deepseek","id":id,"resumeKey":key}),
        )
    };
    assert!(resume("old-99", &json!("a".repeat(64))).is_err());
    assert!(resume("old-1", &old["resumeKey"]).is_err());
    assert!(resume("unknown", &old["resumeKey"]).is_err());
    assert_eq!(resume("old-99", &old["resumeKey"]).unwrap(), true);
    let activated = dispatch(
        &host.1,
        &json!({"op":"discover","plugin":"deepseek","ids":["old-99"]}),
    )
    .unwrap();
    assert_eq!(activated[0]["available"], true);
    assert!(activated[0]["generation"].is_string());
    assert!(resume("old-99", &old["resumeKey"]).is_err());
}
