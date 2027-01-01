//! Desktop loopback gateway. Only validated application operations cross
//! the private pipe. A web client can never select a desktop IPC method.
use crate::service::{Service, IN_USE};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header::{HeaderMap, HeaderValue},
    service::service_fn,
    Request, Response,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    net::TcpListener,
    path::Path,
    sync::{atomic::Ordering, Arc, Weak},
    time::Duration,
};
use tokio::task::JoinHandle;

type Output = Response<Full<Bytes>>;
const MAX: usize = 4 * 1024 * 1024;
pub struct Profile {
    endpoint: std::path::PathBuf,
    _lock: Connection,
}

impl Drop for Profile {
    fn drop(&mut self) {
        // The exclusive profile lock remains held until after unpublishing.
        let _ = std::fs::remove_file(&self.endpoint);
    }
}
pub struct Gateway {
    home: std::path::PathBuf,
    pub instance: uuid::Uuid,
    listener: TcpListener,
    authority: String,
    admin: String,
    lock: Connection,
}
fn lock_profile(home: &Path) -> Result<Connection, String> {
    let db = Connection::open(home.join("gateway.lock")).map_err(|_| "无法打开项目目录锁")?;
    db.busy_timeout(Duration::ZERO)
        .map_err(|_| "无法设置项目目录锁")?;
    db.execute_batch("BEGIN EXCLUSIVE")
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => IN_USE,
            _ => "无法锁定本机项目目录",
        })?;
    Ok(db)
}

impl Gateway {
    pub fn bind(home: &Path) -> Result<Self, String> {
        let lock = lock_profile(home)?;
        for _ in 0..16 {
            let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "无法启动本机监听")?;
            let address = listener.local_addr().map_err(|_| "无法读取本机地址")?;
            // Some Windows machines have an ephemeral range starting at 1024.
            if matches!(address.port(), 0..=1023 | 1719 | 1720 | 1723 | 2049 | 3659 | 4045 | 4190 | 5060 | 5061 | 6000 | 6566 | 6665..=6669 | 6679 | 6697 | 10080)
            {
                continue;
            }
            listener
                .set_nonblocking(true)
                .map_err(|_| "本机端口不可用")?;
            let mut secret = [0u8; 32];
            getrandom::fill(&mut secret).map_err(|_| "创建本机凭据失败")?;
            return Ok(Self {
                home: home.to_owned(),
                instance: uuid::Uuid::new_v4(),
                listener,
                authority: address.to_string(),
                admin: URL_SAFE_NO_PAD.encode(secret),
                lock,
            });
        }
        Err("没有可用的本机端口".into())
    }
    pub fn port(&self) -> u16 {
        self.listener.local_addr().expect("bound listener").port()
    }
    pub fn start(
        self,
        service: Weak<Service>,
        ready: &mut Value,
    ) -> Result<(JoinHandle<()>, Profile), String> {
        let origin = format!("http://{}", self.authority);
        if ready["origin"] != origin {
            return Err("本机网关地址不匹配".into());
        }
        ready["url"] = json!(format!("{origin}/#session={}", self.admin));
        let port = self.port();
        let ctx = Arc::new(Context {
            service,
            origin,
            authority: self.authority,
            admin: self.admin,
        });

        let listener =
            tokio::net::TcpListener::from_std(self.listener).map_err(|_| "无法接管本机端口")?;
        let endpoint = self.home.join("endpoint.json");
        let temp = self.home.join(format!("endpoint.{}.tmp", self.instance));
        let data =
            json!({"port":port,"instance":self.instance.to_string(),"pid":std::process::id()});
        let publish = || -> std::io::Result<()> {
            use std::io::Write;
            let mut file = std::fs::File::create_new(&temp)?;
            file.write_all(data.to_string().as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, &endpoint)
        };
        if publish().is_err() {
            let _ = std::fs::remove_file(temp);
            return Err("无法写入本机网关地址，请检查数据目录权限。".into());
        }
        Ok((
            tokio::spawn(async move {
                let slots = Arc::new(tokio::sync::Semaphore::new(256));
                loop {
                    let Ok((socket, _)) = listener.accept().await else {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    };
                    let Ok(permit) = slots.clone().try_acquire_owned() else {
                        continue;
                    };
                    let ctx = ctx.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let handler = service_fn(move |req| {
                            let ctx = ctx.clone();
                            async move {
                                let mut reply = ctx.handle(req).await;
                                let headers = reply.headers_mut();
                                headers
                                    .insert("cache-control", HeaderValue::from_static("no-store"));
                                headers.insert(
                                    "x-content-type-options",
                                    HeaderValue::from_static("nosniff"),
                                );
                                headers.insert(
                                    "referrer-policy",
                                    HeaderValue::from_static("no-referrer"),
                                );
                                headers.insert("content-security-policy",HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));
                                Ok::<_, Infallible>(reply)
                            }
                        });
                        let _ = hyper::server::conn::http1::Builder::new()
                            .timer(TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10))
                            .serve_connection(TokioIo::new(socket), handler)
                            .await;
                    });
                }
            }),
            Profile {
                endpoint,
                _lock: self.lock,
            },
        ))
    }
}
struct Context {
    service: Weak<Service>,
    origin: String,
    authority: String,
    admin: String,
}
fn reply(status: u16, v: Value) -> Output {
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .body(Full::new(Bytes::from(v.to_string())))
        .unwrap()
}
fn err(status: u16, msg: &str) -> Output {
    reply(status, json!({"error":msg}))
}
fn asset(path: &str) -> Option<(&str, &'static str)> {
    if matches!(path, "/" | "/index.html") {
        return Some(("index.html", "text/html; charset=utf-8"));
    }
    let name = path.strip_prefix("/assets/")?;
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return None;
    }
    Some((
        &path[1..],
        match name.rsplit_once('.')?.1 {
            "css" => "text/css",
            "js" => "text/javascript",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "woff2" => "font/woff2",
            _ => return None,
        },
    ))
}
fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut all = headers.get_all(name).iter();
    let first = all.next()?.to_str().ok()?;
    if all.next().is_some() {
        None
    } else {
        Some(first)
    }
}
impl Context {
    async fn handle(&self, req: Request<Incoming>) -> Output {
        let Some(svc) = self.service.upgrade() else {
            return err(503, "网关已退出");
        };
        if svc.stopping.load(Ordering::SeqCst) {
            return err(503, "网关正在退出");
        }
        let (parts, body) = req.into_parts();
        let h = &parts.headers;
        if single(h, "host") != Some(&self.authority)
            || parts.uri.authority().is_some()
            || (h.contains_key("origin") && single(h, "origin") != Some(&self.origin))
        {
            return err(403, "仅允许本机应用访问");
        }
        let path = parts.uri.path();
        if parts.method == hyper::Method::GET {
            let Some((name, mime)) = asset(path) else {
                return err(404, "文件不存在");
            };
            let file = svc.paths.app.join("dist").join(name);
            return match tokio::fs::read(file).await {
                Ok(bytes) => Response::builder()
                    .header("content-type", mime)
                    .body(Full::new(Bytes::from(bytes)))
                    .unwrap(),
                Err(_) => err(404, "文件不存在"),
            };
        }
        if parts.method != hyper::Method::POST || !matches!(path, "/api" | "/mcp" | "/current") {
            return err(404, "请求无效");
        }
        if path == "/current" && (h.contains_key("origin") || h.contains_key("sec-fetch-site")) {
            return err(403, "仅限本机会话命令");
        }
        let key = single(h, "authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or("");
        if key.len() != 43
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            || (path == "/api" && key != self.admin)
        {
            return err(403, "网关凭据失效，请重新打开客户端");
        }
        if single(h, "content-type") != Some("application/json") {
            return err(415, "需要 JSON 请求");
        }
        let data =
            match tokio::time::timeout(Duration::from_secs(15), Limited::new(body, MAX).collect())
                .await
            {
                Ok(Ok(data)) => data.to_bytes(),
                Ok(Err(_)) => return err(413, "内容过长"),
                Err(_) => return err(408, "请求超时"),
            };
        // Keep the original JSON intact. In particular, avoid rounding ids
        // or serializing deeply nested user data a second time.
        let Ok(raw) = std::str::from_utf8(&data) else {
            return err(400, "内容无效");
        };
        if path == "/api" && raw.contains("\"watch\"") {
            if let Ok(body) = serde_json::from_str::<Value>(raw) {
                if body["action"] == "watch" {
                    return match body["data"]["revision"]
                        .as_u64()
                        .filter(|r| *r <= 9_007_199_254_740_991)
                    {
                        Some(r) => reply(200, svc.watch(r).await),
                        None => err(400, "无效的订阅版本"),
                    };
                }
            }
        }
        let method = match path {
            "/api" => "workspace",
            "/mcp" => "agent",
            _ => "session",
        };
        let token = if path == "/api" { "" } else { key };
        match svc.dispatch(method, json!({"token":token,"raw":raw})).await {
            Ok(result) => reply(200, result),
            Err(reason) => err(400, &reason),
        }
    }
}
