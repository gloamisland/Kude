use super::*;
use crate::Paths;

struct Fixture {
    home: PathBuf,
    core: Option<Core>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        drop(self.core.take());
        let _ = fs::remove_dir_all(&self.home);
    }
}
fn fixture() -> Fixture {
    let home = std::env::temp_dir().join(format!("kude-session-{}", guid()));
    fs::create_dir(&home).unwrap();
    crate::store::initialize(&home).unwrap();
    let db = crate::store::open(&home).unwrap();
    let paths = Paths {
        home: home.clone(),
        legacy: home.clone(),
        root: home.clone(),
        app: home.clone(),
    };
    let project = json!({"id":"p","name":"Project","humanId":"me","owner":"Owner","spaces":[{"id":"s","name":"Space"}],
        "agents":[{"id":"reader","name":"Reader","host":"Claude Code","pluginId":"claude","key":secret().unwrap(),"role":"","spaceIds":["s"]},
        {"id":"writer","name":"Writer","host":"Codex","pluginId":"codex","key":secret().unwrap(),"role":"","spaceIds":["s"]}]});
    db.execute(
        "INSERT INTO projects(id,data) VALUES('p',?)",
        [project.to_string()],
    )
    .unwrap();
    let mut core = Core {
        paths,
        port: 15432,
        instance: guid(),
        tx: std::sync::mpsc::channel().0,
        db,
        projects: HashMap::from([("p".into(), project)]),
        current: "p".into(),
        sessions: Default::default(),
        team: Default::default(),
        app: None,
        revision: 1,
        review: Value::Null,
        request_id: 7,
        elapsed: 0,
        waiting: Default::default(),
        drivers: Default::default(),
        jobs: Default::default(),
    };
    core.drivers.provision(&core.db, &core.paths).unwrap();
    Fixture {
        home,
        core: Some(core),
    }
}
fn ask(c: &mut Core, from: &str, body: &str) -> Value {
    c.route(
        "p",
        "send",
        json!({"actor":from,"message":{"kind":"ask","spaceId":"s","to":"reader","body":body}}),
    )
    .unwrap()
}
fn frame(c: &mut Core, op: &str, params: Value) -> Reply {
    let a = actor(c, "p", "reader").unwrap();
    let token = name(&a["key"]).to_owned();
    request(
        c,
        "agent",
        &json!({"projectId":"p","agentId":"reader","lease":"test-mcp-session","action":op,"params":params}),
        &token,
    )
}
#[test]
fn manual_pair_pins_identity_and_expires_on_leave() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let mut d = json!({"projectId":"p","id":"writer"});
    let pending = action(c, "createPairing", &d).unwrap().unwrap();
    let path = c
        .paths
        .home
        .join("pairings")
        .join(format!("{}.json", name(&pending["code"])));
    let data: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let token = name(&data["token"]);
    assert!(!pending.to_string().contains(token));
    assert!(name(&pending["prompt"]).contains("--session"));
    let source = guid();
    let mut q = json!({"projectId":"p","agentId":"writer","op":"join","code":pending["code"],"proof":crate::agent::proof(token,&source),"source":source});
    let joined = request(c, "session", &q, token).unwrap();
    assert_eq!(joined["hint"], source[28..]);
    assert!(request(c, "session", &q, token).is_err());
    q["op"] = json!("project_context");
    q["args"] = json!({});
    assert!(request(c, "session", &q, token).is_err());
    d["code"] = pending["code"].clone();
    d["hint"] = joined["hint"].clone();
    action(c, "approvePairing", &d).unwrap().unwrap();
    assert_eq!(request(c, "session", &q, token).unwrap()["self"], "writer");
    q["op"] = json!("leave");
    request(c, "session", &q, token).unwrap();
    assert!(!path.exists());
    assert!(request(c, "session", &q, token).is_err());
    let stored =
        c.db.query_row("SELECT data FROM projects WHERE id='p'", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap();
    assert!(stored.contains("boundThread") && !stored.contains(token) && !stored.contains(&source))
}
#[test]
fn one_shot_grant_cannot_follow_a_new_question_or_reply_twice() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    frame(c, "attach", json!({})).unwrap();
    let opts = json!({"mode":"claude","supportsWindow":true,"supportsAnswer":true});
    assert_eq!(frame(c, "noticeWatch", opts.clone()).unwrap_err(), WAIT);
    let session = c.sessions.rows[&key("p", "reader")].notice["session"].clone();
    let data = json!({"projectId":"p","id":"reader","session":session,"spaceId":"s","senderId":"writer","answerOnce":true});
    let armed = action(c, "armNotice", &data).unwrap().unwrap();
    assert!(armed.get("token").is_none());
    let first = ask(c, "writer", "first");
    let second = ask(c, "writer", "second");
    let token = frame(c, "noticeWatch", opts).unwrap()["ready"].clone();
    let reply = frame(c, "noticeDispatch", json!({"token":token})).unwrap();
    assert_eq!(reply["answerOnce"], true);
    frame(c, "noticeResult", json!({"token":token,"ok":true})).unwrap();
    let args = json!({"name":"answer_once","args":{"noticeId":reply["noticeId"],"id":first["id"],"body":"done"}});
    assert!(frame(c, "call", args.clone()).is_err());
    let rows = frame(
        c,
        "call",
        json!({"name":"check_inbox","args":{"triggeredOnly":true,"noticeId":reply["noticeId"]}}),
    )
    .unwrap();
    assert_eq!(array(&rows).len(), 1);
    assert_eq!(rows[0]["id"], first["id"]);
    assert!(frame(
        c,
        "call",
        json!({"name":"reply","args":{"id":first["id"],"body":"invalid"}})
    )
    .is_err());
    assert_eq!(
        frame(c, "call", args.clone()).unwrap()["status"],
        "answered"
    );
    assert!(frame(c, "call", args).is_err());
    assert!(full(c, "p", &second["id"])["answerId"].is_null());
}
#[test]
fn automatic_batch_is_single_use_and_receipts_do_not_mark_read() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "reader").unwrap().clone();
    let first = ask(c, "writer", "first");
    let second = ask(c, "writer", "next");
    let mut auto = Automatic::default();
    auto.session = guid();
    auto.status = "submitted";
    auto.batch = json!({"id":"batch","ids":[first["id"]]});
    let mut row = Session {
        lease: guid(),
        time: now(),
        auto: Some(auto),
        ..Default::default()
    };
    assert_eq!(
        execute(
            c,
            "p",
            &a,
            &mut row,
            "check_inbox",
            &json!({"triggeredOnly":true,"noticeId":"old"})
        )
        .unwrap(),
        json!([])
    );
    let args = json!({"triggeredOnly":true,"noticeId":"batch"});
    let items = execute(c, "p", &a, &mut row, "check_inbox", &args).unwrap();
    assert_eq!(array(&items).len(), 1);
    assert_eq!(items[0]["body"], "first");
    assert_eq!(
        execute(c, "p", &a, &mut row, "check_inbox", &args).unwrap(),
        json!([])
    );
    assert!(full(c, "p", &first["id"])["sessionFetchedAt"].is_number());
    assert_eq!(
        notices::delivery(c, "p", &first["id"], &a["id"]),
        "delivered"
    );
    assert!(full(c, "p", &second["id"])["sessionFetchedAt"].is_null());
    let mut dormant = a;
    dormant["autoLinked"] = json!(true);
    assert_eq!(
        automatic::recovery(c, "p", &dormant, None).unwrap()["recoveryPending"],
        1
    )
}
#[test]
fn mcp_thread_conflict_blocks_even_the_original_until_detach() {
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let a = actor(c, "p", "writer").unwrap().clone();
    let token = name(&a["key"]);
    let mut d = json!({"projectId":"p","agentId":"writer","codexClient":true,"lease":"test-codex-lease","action":"attach"});
    request(c, "agent", &d, token).unwrap();
    d["action"] = json!("call");
    let thread = json!({"fingerprint":hash("a"),"hint":"aabbccdd"});
    d["params"] = json!({"thread":thread,"name":"check_inbox","args":{}});
    request(c, "agent", &d, token).unwrap();
    d["params"]["thread"]["hint"] = json!("deadbeef");
    assert!(request(c, "agent", &d, token).is_err());
    d["params"]["thread"] = thread;
    assert!(request(c, "agent", &d, token).is_err());
    let details = view(c, "p", actor(c, "p", "writer").unwrap());
    assert_eq!(details["threadConflict"], true);
    assert_eq!(details["online"], false)
}

#[test]
fn registered_driver_binds_without_exposing_routing_data_and_stops_cleanly() {
    use hmac::{Hmac, Mac};
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let mut fixture = fixture();
    let c = fixture.core.as_mut().unwrap();
    let plugin = "custom-test";
    let manifest = json!({"schemaVersion":1,"id":plugin,"version":"1.0.0","label":"Test Agent","shell":"tools","transport":"registered","sessionEnv":"CUSTOM_TEST_SESSION_ID","format":"config"});
    assert_eq!(
        registered_digest(&manifest),
        hash(
            r#"{"schemaVersion":1,"id":"custom-test","label":"Test Agent","version":"1.0.0","sessionEnv":"CUSTOM_TEST_SESSION_ID","shell":"tools","transport":"registered","format":"config"}"#
        )
    );
    c.projects.get_mut("p").unwrap()["driverPlugins"] =
        json!([{"manifest":manifest,"sha256":registered_digest(&manifest)}]);
    let root = c.paths.home.join(".kude/sessions").join(plugin);
    fs::create_dir_all(&root).unwrap();
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = server.local_addr().unwrap().port();
    let host = "local:only";
    let token = secret().unwrap();
    let meta =
        json!({"pid":std::process::id(),"title":"Live test","id":host,"token":token,"port":port});
    fs::write(root.join(format!("{}.json", hash(host))), meta.to_string()).unwrap();
    let secret = token.clone();
    let peer = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(6);
        server.set_nonblocking(true).unwrap();
        loop {
            assert!(Instant::now() < deadline, "expected local notification");
            let Ok((stream, _)) = server.accept() else {
                std::thread::sleep(Duration::from_millis(2));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut io = BufReader::new(stream);
            let mut line = String::new();
            io.read_line(&mut line).unwrap();
            let nonce = URL_SAFE_NO_PAD.encode([0u8; 32]);
            let challenge = line.trim().to_owned();
            let mac = |kind: &str, text: &str| {
                let mut h = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
                h.update(
                    json!([kind, plugin, host, challenge, nonce, text])
                        .to_string()
                        .as_bytes(),
                );
                URL_SAFE_NO_PAD.encode(h.finalize().into_bytes())
            };
            writeln!(io.get_mut(), "{nonce} {}", mac("host", "")).unwrap();
            line.clear();
            if io.read_line(&mut line).unwrap_or(0) == 0 {
                continue;
            }
            let envelope: Value = serde_json::from_str(&line).unwrap();
            let text = name(&envelope["text"]);
            assert_eq!(envelope["proof"], mac("notice", text));
            let packet: Value =
                serde_json::from_str(text.strip_prefix("workspace-tools:").unwrap()).unwrap();
            writeln!(io.get_mut(), "ok").unwrap();
            break packet;
        }
    });
    let mut d = json!({"projectId":"p","spaceId":"s"});
    let found = action(c, "discoverSessions", &d).unwrap().unwrap();
    assert!(!found.to_string().contains(host) && !found.to_string().contains(&token));
    let entry = array(&found["sessions"])
        .iter()
        .find(|r| r["pluginId"] == plugin)
        .unwrap();
    assert_eq!(entry["available"], true);
    d["items"] = json!([{"key":entry["key"],"name":"Joined"}]);
    d["ownMentions"] = json!(true);
    let result = action(c, "bindSessions", &d).unwrap().unwrap();
    let id = name(&result["ids"][0]);
    let packet = peer.join().unwrap();
    assert_eq!(packet["notice"]["action"], "receive");
    assert_eq!(packet["notice"]["handshake"], true);
    let file = PathBuf::from(name(&packet["notice"]["file"]));
    let descriptor: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let token = name(&descriptor["token"]);
    let req = json!({"projectId":"p","agentId":id,"op":"check_inbox","proof":crate::agent::proof(token,host),"code":descriptor["code"],"args":{"triggeredOnly":true,"noticeId":packet["notice"]["id"]}});
    let reply = request(c, "session", &req, token).unwrap();
    assert_eq!(reply["connected"], true);
    assert_eq!(reply["self"], id);
    let snap = view(c, "p", actor(c, "p", id).unwrap());
    assert_eq!(snap["automatic"]["ownMentions"], true);
    assert_eq!(snap["online"], true);
    let off = json!({"projectId":"p","id":id,"session":snap["automatic"]["session"]});
    action(c, "stopAutomatic", &off).unwrap().unwrap();
    assert!(!file.exists());
    assert!(request(c, "session", &req, token).is_err());
    assert!(!busy(c, "p", id));
}

#[test]
fn claude_named_pipe_keeps_user_data_out_of_prompt_and_supports_one_off_mentions() {
    use std::{sync::mpsc, time::Duration};
    use tokio::{io::AsyncReadExt, net::windows::named_pipe::ServerOptions};
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    let dir = c.paths.home.join("claude/sessions");
    fs::create_dir_all(&dir).unwrap();
    let pid = std::process::id();
    let session = guid();
    let token = guid();
    let pipe = format!(r"\\.\pipe\LOCAL\cc-msg-{}", guid().replace('-', ""));
    let meta = json!({"pid":pid,"name":"Selected window","sessionId":session,"cwd":c.paths.home,"peerProtocol":1,"messagingSocketPath":pipe,"procStart":"123"});
    fs::write(dir.join(format!("{pid}.json")), meta.to_string()).unwrap();
    fs::write(
        dir.join(format!("{pid}.deadbeef.key")),
        json!({"procStartFt":"123","peerToken":token}).to_string(),
    )
    .unwrap();
    let (ready, rx) = mpsc::channel();
    let peer = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (tx, mut data) = tokio::sync::mpsc::channel(2);
                for _ in 0..10 {
                    let mut server = ServerOptions::new().create(&pipe).unwrap();
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        if server.connect().await.is_err() {
                            return;
                        }
                        let mut text = String::new();
                        let _ = server.read_to_string(&mut text).await;
                        if !text.is_empty() {
                            let _ = tx.send(text).await;
                        }
                    });
                }
                ready.send(()).unwrap();
                tokio::time::timeout(Duration::from_secs(6), data.recv())
                    .await
                    .unwrap()
                    .unwrap()
            })
    });
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let d = json!({"projectId":"p","spaceId":"s"});
    let picker = action(c, "discoverSessions", &d).unwrap().unwrap();
    let item = &picker["sessions"][0];
    assert_eq!(item["title"], "Selected window");
    assert_eq!(item["available"], true);
    assert!(!picker.to_string().contains(&session));
    let selected = json!({"projectId":"p","spaceId":"s","items":[{"name":"Hidden display name","key":item["key"]}],"ownMentions":true});
    let bound = action(c, "bindSessions", &selected).unwrap().unwrap();
    let id = name(&bound["ids"][0]);
    let bytes = peer.join().unwrap();
    let mut lines = bytes
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap());
    assert_eq!(lines.next().unwrap()["token"], token);
    let message = lines.next().unwrap();
    let text = name(&message["message"]["content"]);
    assert!(
        !text.contains(&session) && !text.contains(&token) && !text.contains("Hidden display name")
    );
    assert!(text.contains("'--session'"));
    let batch = text.rsplit_once(" receive --noticeId ").unwrap().1;
    let k = key("p", id);
    let pair = c.sessions.rows[&k].pair.clone().unwrap();
    let mut req = json!({"projectId":"p","agentId":id,"op":"check_inbox","code":pair.code,
        "proof":crate::agent::proof(&pair.token,&session),"args":{"triggeredOnly":true,"noticeId":batch}});
    assert_eq!(
        request(c, "session", &req, &pair.token).unwrap()["connected"],
        true
    );
    let a = actor(c, "p", id).unwrap().clone();
    let snap = view(c, "p", &a);
    assert_eq!(snap["automatic"]["ownMentions"], true);
    let mut change = json!({"projectId":"p","id":id,"session":snap["automatic"]["session"],"scope":"own","enabled":false});
    action(c, "setMentions", &change).unwrap().unwrap();
    let post = json!({"id":"post","kind":"post","from":"me","to":"*","spaceId":"s","mentions":[id],"body":"test mention"});
    c.db.execute(
        "INSERT INTO messages VALUES('p','post',?)",
        [post.to_string()],
    )
    .unwrap();
    c.db.execute(
        "INSERT INTO deliveries VALUES('p','post',?,'delivered')",
        [id],
    )
    .unwrap();
    let state = |c: &Core| {
        let mut items = [post.clone()];
        decorate(c, "p", &mut items);
        items[0]["mentionStatus"][id].clone()
    };
    assert_eq!(state(c), "silent");
    change["spaceId"] = json!("s");
    change["messageId"] = json!("post");
    action(c, "remindMention", &change).unwrap().unwrap();
    assert_eq!(state(c), "queued");
    assert!(action(c, "remindMention", &change).unwrap().is_err());
    c.sessions
        .rows
        .get_mut(&k)
        .unwrap()
        .auto
        .as_mut()
        .unwrap()
        .batch = json!({"id":"once","ids":["post"]});
    req["args"]["noticeId"] = json!("once");
    assert_eq!(
        request(c, "session", &req, &pair.token).unwrap()[0]["body"],
        "test mention"
    );
    assert_eq!(state(c), "fetched");
    assert_eq!(view(c, "p", &a)["automatic"]["ownMentions"], false);
    assert!(action(c, "remindMention", &change).unwrap().is_err());
    action(c, "stopAutomatic", &change).unwrap().unwrap();
    assert!(action(c, "bindSessions", &selected).unwrap().is_err())
}

#[test]
fn process_plugin_without_a_bundled_host() {
    use crate::{driver_process as runtime, operations};
    let mut f = fixture();
    let c = f.core.as_mut().unwrap();
    c.projects.get_mut("p").unwrap()["agents"] = json!([]);
    let q = json!({"projectId":"p","spaceId":"s"});
    for plugin in packaged() {
        c.drivers
            .change(&c.db, &c.paths.home, name(&plugin["id"]), None)
            .unwrap();
    }
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    assert_eq!(c.drivers.unloaded.len(), packaged().len());
    let blank = action(c, "discoverSessions", &q).unwrap().unwrap();
    assert_eq!(blank["sessions"], json!([]));
    assert!(array(&blank["warnings"]).is_empty());
    let dir = f.home.join("drivers");
    fs::create_dir(&dir).unwrap();
    let exe = dir.join("driver.exe");
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../test/process-driver.rs");
    assert!(std::process::Command::new("rustc")
        .arg("--edition=2021")
        .arg("--target")
        .arg("x86_64-pc-windows-msvc")
        .arg(fixture)
        .arg("-o")
        .arg(&exe)
        .status()
        .unwrap()
        .success());
    let m=operations::validate(json!({"id":"quartz","label":"Quartz","schemaVersion":1,"version":"1.0.0","transport":"process","shell":"tools","openSession":true,"extension":"manage","resumeSession":true,"lifecycle":true}),true).unwrap();
    assert!(operations::validate(json!({"transport":"registered","extension":"manage","shell":"tools","id":"quartz","label":"Quartz","version":"1.0.0","schemaVersion":1}),true).is_err());
    fs::write(dir.join("plugin.json"), m.to_string()).unwrap();
    let fresh = || crate::packages::Package::from_dir(&dir).unwrap();
    let pkg = fresh();
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(pkg))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(c.projects.get_mut("p").unwrap());
    assert!(!operations::enabled(&c.projects["p"], "quartz"));
    operations::action(
        c,
        "setPlugin",
        &json!({"projectId":"p","pluginId":"quartz","enabled":true}),
    )
    .unwrap();
    let mut upgrade = fresh();
    upgrade.record["manifest"]["version"] = json!("1.1.0");
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(upgrade))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(c.projects.get_mut("p").unwrap());
    assert!(operations::enabled(&c.projects["p"], "quartz"));
    let r = c.drivers.installed["quartz"].clone();
    let file = crate::packages::executable(&f.home, &r).unwrap();
    let dir = file.parent().unwrap();
    assert!(runtime::extension(&f.home, &r, "command").is_err());
    for (op, state) in [
        ("extension-check", "missing"),
        ("extension-install", "installed"),
        ("extension-check", "installed"),
    ] {
        assert_eq!(
            runtime::extension(&f.home, &r, op).unwrap(),
            json!({"state":state})
        );
    }
    assert!(c.driver("p", "quartz", "bad-response", &json!({})).is_err());
    assert!(c.driver("p", "quartz", "crash", &json!({})).is_err());
    assert_eq!(
        c.driver("p", "quartz", "openSession", &json!({})).unwrap(),
        true
    );
    let instance = c.driver("p", "quartz", "instance", &json!({})).unwrap();
    let mut other = c.projects["p"].clone();
    other["id"] = json!("other");
    c.projects.insert("other".into(), other);
    let mut toggle = json!({"projectId":"p","pluginId":"quartz","enabled":false});
    operations::action(c, "setPlugin", &toggle).unwrap();
    assert!(c.driver("p", "quartz", "instance", &json!({})).is_err());
    assert_eq!(
        c.driver("other", "quartz", "instance", &json!({})).unwrap(),
        instance
    );
    toggle["projectId"] = json!("other");
    operations::action(c, "setPlugin", &toggle).unwrap();
    toggle["projectId"] = json!("p");
    toggle["enabled"] = json!(true);
    operations::action(c, "setPlugin", &toggle).unwrap();
    assert_ne!(
        c.driver("p", "quartz", "instance", &json!({})).unwrap(),
        instance
    );
    let list = action(c, "discoverSessions", &q).unwrap().unwrap();
    let rows = array(&list["sessions"]);
    assert_eq!(rows.len(), 2, "{list}");
    assert!(!list.to_string().contains("private-route"));
    let row = rows.iter().find(|v| v["available"] == true).unwrap();
    let history = rows.iter().find(|v| v["history"] == true).unwrap();
    assert_eq!(history["available"], false);
    assert_eq!(history["title"], "Yesterday");
    assert_eq!(history["canResume"], true);
    let join = json!({"projectId":"p","spaceId":"s","items":[{"key":row["key"],"name":"Example"}]});
    fs::write(dir.join("reject"), b"1").unwrap();
    assert!(action(c, "bindSessions", &join).unwrap().is_err());
    assert!(!dir.join("lease").exists());
    assert!(array(&c.projects["p"]["agents"]).is_empty());
    assert!(!dir.join("delivered").exists());
    fs::remove_file(dir.join("reject")).unwrap();
    let result = action(c, "bindSessions", &join).unwrap().unwrap();
    let id = name(&result["ids"][0]);
    assert!(dir.join("lease").is_file());
    let start = std::time::Instant::now();
    let packet = loop {
        if let Ok(b) = fs::read(dir.join("delivered")) {
            if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                break v;
            }
        }
        assert!(start.elapsed().as_secs() < 6, "plugin did not deliver");
        std::thread::sleep(std::time::Duration::from_millis(10))
    };
    let notice = &packet["params"]["notice"];
    assert_eq!(notice["handshake"], true);
    let descriptor: Value =
        serde_json::from_slice(&fs::read(name(&notice["file"])).unwrap()).unwrap();
    let token = name(&descriptor["token"]);
    let req = json!({"projectId":"p","agentId":id,"op":"check_inbox","proof":crate::agent::proof(token,"private-route"),"code":descriptor["code"],"args":{"triggeredOnly":true,"noticeId":notice["id"]}});
    assert_eq!(
        request(c, "session", &req, token).unwrap()["connected"],
        true
    );
    let snap = view(c, "p", actor(c, "p", id).unwrap());
    action(
        c,
        "stopAutomatic",
        &json!({"projectId":"p","id":id,"session":snap["automatic"]["session"]}),
    )
    .unwrap()
    .unwrap();
    assert!(request(c, "session", &req, token).is_err());
    assert!(!dir.join("lease").exists());
    c.drivers.remove(&r);
    assert_eq!(
        runtime::extension(&f.home, &r, "extension-uninstall").unwrap()["state"],
        "missing"
    );
    fs::write(&file, b"replaced").unwrap();
    assert!(c.driver("p", "quartz", "discover", &Value::Null).is_err());
    c.drivers.change(&c.db, &f.home, "quartz", None).unwrap();
    assert!(!file.exists());
    let mut stale_project = c.projects["p"].clone();
    c.drivers
        .change(&c.db, &f.home, "quartz", Some(fresh()))
        .unwrap();
    c.drivers = runtime::Pool::load(&c.db).unwrap();
    c.drivers.hydrate(&mut stale_project);
    assert!(!operations::enabled(&stale_project, "quartz"));
    c.drivers.change(&c.db, &f.home, "quartz", None).unwrap();
    for plugin in packaged() {
        let id = name(&plugin["id"]);
        let pkg = crate::packages::source(&c.paths, id).unwrap();
        c.drivers
            .change(&c.db, &c.paths.home, id, Some(pkg))
            .unwrap();
    }
    assert!(runtime::Pool::load(&c.db).unwrap().unloaded.is_empty());
}
