//! Desktop execution loop. All OS handles and database connections are Rust-owned.
//! The trusted policy is compiled into the executable; no eval of profile data.
use crate::Paths;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use hmac::{Hmac, Mac};
use rquickjs::{CatchResultExt, Context, Ctx, Function, Runtime, TypedArray};
use rusqlite::{functions::FunctionFlags, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;
fn encode<'js>(ctx: Ctx<'js>, s: String, format: String) -> rquickjs::Result<TypedArray<'js, u8>> {
    let bytes = match format.as_str() {
        "base64" => STANDARD.decode(s).map_err(|_| rquickjs::Error::Unknown)?,
        "base64url" => URL_SAFE_NO_PAD
            .decode(s)
            .map_err(|_| rquickjs::Error::Unknown)?,
        _ => s.into_bytes(),
    };
    TypedArray::new_copy(ctx, bytes)
}
fn decode(arr: TypedArray<'_, u8>, fmt: String) -> rquickjs::Result<String> {
    let b = arr.as_bytes().ok_or(rquickjs::Error::Unknown)?;
    Ok(match fmt.as_str() {
        "base64" => STANDARD.encode(b),
        "base64url" => URL_SAFE_NO_PAD.encode(b),
        "hex" => b.iter().map(|v| format!("{v:02x}")).collect(),
        "strict" => std::str::from_utf8(b)
            .map_err(|_| rquickjs::Error::Unknown)?
            .to_string(),
        _ => String::from_utf8_lossy(b).into_owned(),
    })
}
#[derive(Default)]
struct Host {
    db: HashMap<u64, Connection>,
    serial: u64,
    dirty: Arc<Mutex<Vec<(String, String)>>>,
}
fn file_meta(file: &fs::File) -> io::Result<Value> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(io::Error::other)?;
    let mut d = meta(file.metadata()?);
    d["ino"] =
        json!(((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)).to_string());
    d["dev"] = json!(info.dwVolumeSerialNumber);
    d["nlink"] = json!(info.nNumberOfLinks);
    Ok(d)
}
fn meta(m: fs::Metadata) -> Value {
    let kind = if m.file_attributes() & 1024 != 0 {
        "link"
    } else if m.is_dir() {
        "directory"
    } else {
        "file"
    };
    json!({"kind":kind,"size":m.len(),"mtimeMs":m.last_write_time().saturating_sub(116444736000000000)/10000})
}
impl Host {
    fn sql(&mut self, p: &Value) -> ResultBox<Value> {
        let db = self
            .db
            .get(&p[0].as_u64().ok_or("missing connection")?)
            .ok_or("closed")?;
        let mode = p[1].as_str().ok_or("mode")?;
        let sql = p[2].as_str().ok_or("sql")?;
        if mode == "exec" {
            db.execute_batch(sql)?;
            return Ok(Value::Null);
        }
        let mut stmt = db.prepare_cached(sql)?;
        let mut bindings = p[3].as_array().ok_or("args")?.clone();
        if bindings.len() == 1 && bindings[0].is_object() {
            let obj = bindings.pop().unwrap();
            bindings = (1..=stmt.parameter_count())
                .map(|i| {
                    let name = stmt.parameter_name(i).ok_or("missing parameter name")?;
                    obj.get(name)
                        .or_else(|| obj.get(&name[1..]))
                        .cloned()
                        .ok_or("missing named parameter")
                })
                .collect::<Result<Vec<_>, _>>()?;
        }
        let args = bindings
            .iter()
            .map(|v| match v {
                Value::Null => rusqlite::types::Value::Null,
                Value::String(s) => s.clone().into(),
                Value::Bool(b) => (*b as i64).into(),
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        i.into()
                    } else {
                        n.as_f64().unwrap_or_default().into()
                    }
                }
                _ => v.to_string().into(),
            })
            .collect::<Vec<rusqlite::types::Value>>();
        let params = rusqlite::params_from_iter(args);
        if mode == "run" {
            let n = stmt.execute(params)?;
            return Ok(json!({"changes":n,"lastInsertRowid":db.last_insert_rowid()}));
        }
        let names = stmt
            .column_names()
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>();
        let mut cursor = stmt.query(params)?;
        let mut result = vec![];
        while let Some(row) = cursor.next()? {
            let mut data = json!({});
            use rusqlite::types::ValueRef::*;
            for (i, k) in names.iter().enumerate() {
                data[k] = match row.get_ref(i)? {
                    Null => Value::Null,
                    Integer(n) => json!(n),
                    Real(n) => json!(n),
                    Text(t) => Value::String(std::str::from_utf8(t)?.to_string()),
                    Blob(_) => return Err("unexpected blob".into()),
                }
            }
            if mode == "get" {
                return Ok(data);
            }
            result.push(data)
        }
        Ok(if mode == "get" {
            Value::Null
        } else {
            Value::Array(result)
        })
    }
    fn invoke(&mut self, k: &str, p: &Value) -> ResultBox<Value> {
        let arg = |i: usize| p[i].as_str().ok_or("invalid string");
        let path = || arg(0).map(Path::new);
        Ok(match k {
            "database" => {
                let db = if p[1] == true {
                    Connection::open_with_flags(
                        path()?,
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                    )?
                } else {
                    Connection::open(path()?)?
                };
                db.busy_timeout(Duration::from_secs(3))?;
                db.create_scalar_function(
                    "fold_case",
                    1,
                    FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_UTF8,
                    |c| Ok(c.get::<String>(0).unwrap_or_default().to_lowercase()),
                )?;
                let dirty = self.dirty.clone();
                db.create_scalar_function(
                    "outbox_changed",
                    2,
                    FunctionFlags::SQLITE_UTF8,
                    move |c| {
                        dirty.lock().unwrap().push((c.get(0)?, c.get(1)?));
                        Ok(None::<i32>)
                    },
                )?;
                self.serial += 1;
                self.db.insert(self.serial, db);
                json!(self.serial)
            }
            "close" => {
                self.db.remove(&p[0].as_u64().ok_or("invalid id")?);
                Value::Null
            }
            "admit" => crate::admission::check(&p[0])?,
            "route" => {
                let db = self.db.get_mut(&p[0].as_u64().ok_or("invalid id")?).ok_or("closed")?;
                crate::routing::dispatch(db, &p[1])?
            }
            "sql" => return self.sql(p),
            "uuid" => json!(uuid::Uuid::new_v4().to_string()),
            "random" => {
                let mut bytes =
                    vec![0; p[0].as_u64().filter(|n| *n <= 4096).ok_or("size")? as usize];
                getrandom::fill(&mut bytes).map_err(|_| "random")?;
                json!(STANDARD.encode(bytes))
            }
            "equal" => {
                let a = STANDARD.decode(arg(0)?)?;
                let b = STANDARD.decode(arg(1)?)?;
                let mut mac = Hmac::<Sha256>::new_from_slice(&[0u8; 32])?;
                mac.update(&a);
                let mut cmp = Hmac::<Sha256>::new_from_slice(&[0u8; 32])?;
                cmp.update(&b);
                json!(a.len() == b.len() && cmp.verify(&mac.finalize().into_bytes()).is_ok())
            }
            "digest" => {
                let parts = p[0].as_array().ok_or("data")?;
                let bytes = |v: &Value| STANDARD.decode(v.as_str().unwrap_or(""));
                if let Some(key) = p[1].as_str() {
                    let mut mac = Hmac::<Sha256>::new_from_slice(&STANDARD.decode(key)?)?;
                    for item in parts {
                        mac.update(&bytes(item)?)
                    }
                    json!(STANDARD.encode(mac.finalize().into_bytes()))
                } else {
                    let mut hash = Sha256::new();
                    for item in parts {
                        hash.update(bytes(item)?)
                    }
                    json!(STANDARD.encode(hash.finalize()))
                }
            }
            "url" => {
                let url = if let Some(base) = p[1].as_str() {
                    url::Url::parse(base)?.join(arg(0)?)?
                } else {
                    url::Url::parse(arg(0)?)?
                };
                json!({"protocol":format!("{}:",url.scheme()),"rest":&url.as_str()[url.scheme().len()+1..],
      "username":url.username(),"password":url.password().unwrap_or(""),"hostname":url.host_str().unwrap_or(""),"pathname":url.path(),"port":url.port().map(|n|n.to_string()).unwrap_or_default(),"origin":url.origin().ascii_serialization(),"search":url.query().unwrap_or(""),"hash":url.fragment().unwrap_or("")})
            }
            "join" | "resolve" => {
                let mut out = PathBuf::new();
                for s in p[0].as_array().ok_or("paths")? {
                    out.push(s.as_str().ok_or("path")?)
                }
                json!(if k == "resolve" {
                    std::path::absolute(out)?
                } else {
                    out
                })
            }
            "dirname" => json!(path()?.parent().unwrap_or(path()?)),
            "basename" => json!(path()?.file_name().unwrap_or_default().to_string_lossy()),
            "extname" => json!(path()?
                .extension()
                .map(|s| format!(".{}", s.to_string_lossy()))
                .unwrap_or_default()),
            "mkdir" => {
                if p[1] == true {
                    fs::create_dir_all(path()?)?
                } else {
                    fs::create_dir(path()?)?
                }
                Value::Null
            }
            "stat" => {
                let m = fs::symlink_metadata(path()?)?;
                if m.is_file() && m.file_attributes() & 1024 == 0 {
                    file_meta(
                        &fs::OpenOptions::new()
                            .access_mode(0x80)
                            .custom_flags(0x00200000)
                            .open(path()?)?,
                    )?
                } else {
                    meta(m)
                }
            }
            "readdir" => {
                let mut out = vec![];
                for e in fs::read_dir(path()?)? {
                    let e = e?;
                    let mut d = meta(e.metadata()?);
                    d["name"] = json!(e.file_name().to_string_lossy());
                    out.push(d)
                }
                Value::Array(out)
            }
            "realpath" => {
                let s = fs::canonicalize(path()?)?;
                let s = s.to_string_lossy();
                json!(s.strip_prefix(r"\\?\").unwrap_or(&s))
            }
            "record" | "read" => {
                let mut file = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x00200000)
                    .open(path()?)?;
                let stat = file_meta(&file)?;
                let max = if k == "record" {
                    65536
                } else {
                    16 * 1024 * 1024
                };
                if (k == "record" && stat["nlink"] != 1) || stat["kind"] != "file" {
                    return Err("expected regular file".into());
                }
                let mut bytes = vec![];
                Read::by_ref(&mut file)
                    .take(max + 1)
                    .read_to_end(&mut bytes)?;
                if bytes.len() > max as usize {
                    return Err("file too large".into());
                }
                if k == "record" {
                    json!({"meta":stat,"data":STANDARD.encode(bytes)})
                } else {
                    json!(STANDARD.encode(bytes))
                }
            }
            "write" => {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .create_new(p[2] == true)
                    .truncate(true)
                    .custom_flags(0x00200000)
                    .open(path()?)?;
                file.write_all(&STANDARD.decode(arg(1)?)?)?;
                Value::Null
            }
            "unlink" => {
                fs::remove_file(path()?)?;
                Value::Null
            }
            "rmdir" => {
                fs::remove_dir(path()?)?;
                Value::Null
            }
            "alive" => json!(alive(p[0].as_u64().ok_or("pid")? as u32)),
            _ => return Err("unsupported operation".into()),
        })
    }
    fn call(&mut self, k: String, args: String) -> String {
        let result = serde_json::from_str(&args)
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)
            .and_then(|p| self.invoke(&k, &p));
        let mut data = match result {
            Ok(v) => json!({"result":v}),
            Err(e) => {
                let code = match e.downcast_ref::<io::Error>().map(|e| e.kind()) {
                    Some(io::ErrorKind::NotFound) => "ENOENT",
                    Some(io::ErrorKind::AlreadyExists) => "EEXIST",
                    Some(io::ErrorKind::PermissionDenied) => "EACCES",
                    _ => "EIO",
                };
                if cfg!(test) && k == "sql" {
                    eprintln!("SQL: {e}")
                }
                json!({"error":e.to_string(),"code":code})
            }
        };
        let mut dirty = self.dirty.lock().unwrap();
        if !dirty.is_empty() {
            data["dirty"] = json!(std::mem::take(&mut *dirty))
        }
        data.to_string()
    }
}
fn alive(id: u32) -> bool {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id) else {
            return false;
        };
        let mut code = 0;
        let active = GetExitCodeProcess(handle, &mut code).is_ok() && code == 259;
        let _ = CloseHandle(handle);
        active
    }
}
pub(crate) fn run(
    paths: Paths,
    port: u16,
    instance: String,
    rx: mpsc::Receiver<Value>,
    tx: mpsc::Sender<Value>,
) -> Result<(), String> {
    let mut env = std::env::vars()
        .filter(|(k, _)| {
            !matches!(
                k.to_uppercase().as_str(),
                "NODE_OPTIONS"
                    | "NODE_PATH"
                    | "TANDEM_NODE"
                    | "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
                    | "ELECTRON_RUN_AS_NODE"
            )
        })
        .collect::<HashMap<_, _>>();
    env.insert(
        "TANDEM_HOME".into(),
        paths.home.to_string_lossy().into_owned(),
    );
    if cfg!(test) {
        env.insert("TANDEM_SMOKE".into(), "1".into());
    }
    execute(env, port, instance, rx, tx)
}
pub(crate) fn execute(
    env: HashMap<String, String>,
    port: u16,
    instance: String,
    rx: mpsc::Receiver<Value>,
    tx: mpsc::Sender<Value>,
) -> Result<(), String> {
    let driver = port == 0;
    let runtime = Runtime::new().map_err(|e| e.to_string())?;
    runtime.set_max_stack_size(4 * 1024 * 1024);
    let context = Context::full(&runtime).map_err(|e| e.to_string())?;
    let config = json!({"env":env,"port":port,"instance":instance,"userHome":dirs::home_dir(),"versions":{},"pid":std::process::id(),"platform":"win32","execPath":std::env::current_exe().map_err(|e|e.to_string())?});
    let t = Instant::now();
    let mut host = Host::default();
    context.with(|ctx| {
        let setup = || -> rquickjs::Result<()> {
            let g = ctx.globals();
            g.set("__config", config.to_string())?;
            g.set(
                "__now",
                Function::new(ctx.clone(), move || t.elapsed().as_millis() as f64)?,
            )?;
            g.set(
                "__invoke",
                Function::new(
                    ctx.clone(),
                    rquickjs::function::MutFn::new(move |k: String, a: String| host.call(k, a)),
                )?,
            )?;
            g.set("__bytes", Function::new(ctx.clone(), encode)?)?;
            g.set("__string", Function::new(ctx.clone(), decode)?)?;
            g.set(
                "__trace",
                Function::new(ctx.clone(), |line: String| {
                    if cfg!(test) {
                        eprintln!("{line}")
                    }
                })?,
            )?;
            g.set(
                "__emit",
                Function::new(ctx.clone(), move |s: String| {
                    if let Ok(data) = serde_json::from_str(&s) {
                        let _ = tx.send(data);
                    }
                })?,
            )?;
            if driver {
                g.set(
                    "__driverCall",
                    Function::new(
                        ctx.clone(),
                        |kind: String, params: String| -> rquickjs::Result<String> {
                            let p: Value = serde_json::from_str(&params)
                                .map_err(|_| rquickjs::Error::Unknown)?;
                            io_task(&kind, &p)
                                .map(|v| v.to_string())
                                .map_err(|_| rquickjs::Error::Unknown)
                        },
                    )?,
                )?;
                ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/driver-policy.js")))?;
            } else {
                ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/policy.js")))?;
            }

            Ok(())
        };
        setup().catch(&ctx).map_err(|e| format!("{e:?}"))
    })?;
    loop {
        let mut wait = 60000;
        for _ in 0..3 {
            while runtime
                .execute_pending_job()
                .map_err(|e| format!("{e:?}"))?
            {}
            wait = context.with(|ctx| {
                ctx.eval::<u64, _>("nextTick()")
                    .catch(&ctx)
                    .map_err(|e| format!("{e:?}"))
            })?;
            if !runtime.is_job_pending() {
                break;
            }
        }
        if context.with(|ctx| {
            ctx.eval::<bool, _>("globalThis.finished===true")
                .unwrap_or(false)
        }) {
            break;
        }
        let msg = match rx.recv_timeout(Duration::from_millis(wait.min(60000))) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            _ => break,
        };
        if msg.is_null() {
            break;
        }
        if driver && msg["method"] == "init" {
            crate::driver_process::load(&context, &msg)?;
        }
        context.with(|ctx| {
            let f: Function = ctx
                .globals()
                .get("dispatchEventFromRust")
                .map_err(|e| format!("{e:?}"))?;
            let v = ctx
                .json_parse(msg.to_string())
                .map_err(|e| format!("{e:?}"))?;
            f.call::<_, ()>((v,))
                .catch(&ctx)
                .map_err(|e| format!("{e:?}"))
        })?;
    }
    Ok(())
}

// Only callable by compiled desktop code. User inputs are arguments, never a shell command.
pub fn io_task(kind: &str, p: &Value) -> Result<Value, String> {
    if kind == "loadedThread" {
        let thread = p["thread"].as_str().ok_or("thread")?;
        let address = p["address"].as_str().ok_or("address")?;
        return Ok(json!(tauri::async_runtime::block_on(async {
            matches!(
                tokio::time::timeout(
                    Duration::from_secs(3),
                    crate::mcp::session::live::loaded(address, thread)
                )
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
        return tauri::async_runtime::block_on(async {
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
