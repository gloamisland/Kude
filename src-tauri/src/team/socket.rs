//! One reconnect state per enrolled project. Only a validated directory makes
//! an open transport eligible to send or receive application packets.
use super::*;
use crate::inbound::id;
use std::{collections::HashSet, time::Duration};

impl Link {
    pub(super) fn write(&mut self, tx: &mpsc::Sender<Value>, frame: Value) -> bool {
        let Some(socket) = self.socket else {
            return false;
        };
        if !self.opened || self.buffered > 1024 * 1024 {
            return false;
        }
        let route = frame["op"] == "route";
        if route {
            let now = Instant::now();
            let elapsed = self
                .refill
                .replace(now)
                .map_or(0., |last| now.duration_since(last).as_secs_f64());
            self.tokens = (self.tokens + 16. * elapsed).min(24.);
            if self.tokens < 1. {
                return false;
            }
            self.tokens -= 1.;
        }
        let text = frame.to_string();
        if text.len() > if route { 98304 } else { 131072 } {
            self.error = http::reason("too_large").into();
            return false;
        }
        if tx
            .send(json!({"event":"relaySocket","op":"send","socket":socket,"text":text}))
            .is_err()
        {
            return false;
        }
        self.buffered += text.len();
        true
    }
    fn register(&mut self, tx: &mpsc::Sender<Value>, local: Value) {
        if !self.opened || local == self.registered {
            return;
        }
        self.registrations
            .retain(|t| t.elapsed() < Duration::from_millis(10050));
        if self.registrations.len() >= 22 {
            return;
        }
        let key = self.channel.as_ref().map(|x| &x.key);
        if self.write(tx, json!({"op":"register","agents":local,"boxKey":key})) {
            self.registered = local;
            self.registrations.push_back(Instant::now());
        }
    }
    fn offline(&mut self) {
        self.online = false;
        for member in &mut self.members {
            member["gatewayOnline"] = json!(false);
        }
    }
}

pub(super) fn reclaim(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let p = &c.projects[pid];
    if p["credentials"].is_null()
        || p["connectionReplaced"] != true
        || p["accessBlocked"] != true
        || d["confirm"] != true
        || c.team.links.get(pid).is_some_and(|x| x.reclaiming)
    {
        return Err("请先确认是否将团队连接切回此设备".into());
    }
    let link = c.team.links.entry(pid.to_owned()).or_default();
    link.reclaiming = true;
    link.error.clear();
    connect(c, pid);
    ok()
}

fn connect(c: &mut Core, pid: &str) {
    let creds = &c.projects[pid]["credentials"];
    let link = c.team.links.entry(pid.to_owned()).or_default();
    link.retry_at = None;
    match secure::Channel::load(&c.db, &c.paths.home, pid, name(&creds["memberId"])) {
        Ok(channel) => link.channel = Some(channel),
        Err(e) => {
            link.error = e;
            link.reclaiming = false;
            link.retry_at = Some(Instant::now() + Duration::from_secs(30));
            c.notify();
            return;
        }
    }
    let url = match http::address(name(&creds["url"])) {
        Ok(url) => format!("{}/v1/connect", url.replacen("http", "ws", 1)),
        Err(e) => {
            link.error = e;
            link.reclaiming = false;
            c.notify();
            return;
        }
    };
    c.team.next_socket += 1;
    let socket = c.team.next_socket;
    link.socket = Some(socket);
    link.deadline = Some(Instant::now() + Duration::from_secs(12));
    let auth = format!("Bearer {}", name(&creds["token"]));
    let _ = c
        .tx
        .send(json!({"event":"relaySocket","op":"connect","socket":socket,"url":url,"auth":auth}));
    c.notify();
}

fn disconnect(c: &mut Core, pid: &str, code: u64) {
    let Some(link) = c.team.links.get_mut(pid) else {
        return;
    };
    if let Some(socket) = link.socket.take() {
        let _ =
            c.tx.send(json!({"event":"relaySocket","op":"close","socket":socket}));
    }
    for create in link.creates.drain(..) {
        let _ = create.tx.send(Err(INTERRUPTED.into()));
    }
    link.offline();
    link.channel = None;
    link.last_directory = Value::Null;
    link.opened = false;
    link.deadline = None;
    link.retry_at = None;
    let p = c.projects.get_mut(pid).unwrap();
    if matches!(code, 4003 | 4009) {
        link.reclaiming = false;
        link.members.clear();
        link.invite = None;
        link.error.clear();
        p["peers"] = json!([]);
        p["accessBlocked"] = json!(true);
        let _ =
            c.db.execute("DELETE FROM library_cache WHERE project=?", [pid]);
        if code == 4009 {
            p["connectionReplaced"] = json!(true);
        } else {
            remove(p, "connectionReplaced");
        }
        for a in p["agents"].as_array_mut().into_iter().flatten() {
            remove(a, "focusSpaceId");
        }
        c.revoke(pid);
        if c.save(pid).is_err() {
            c.team.links.get_mut(pid).unwrap().error =
                "无法保存团队访问状态，请检查本机数据目录".into();
        }
    } else if link.reclaiming {
        // Do not let a delayed automatic reconnect displace another device.
        link.reclaiming = false;
        if link.error.is_empty() {
            link.error = "未能切回此设备，请检查连接后重试。".into();
        }
    } else {
        let delay = (400u64 << link.attempts.min(6)).min(15000)
            + u64::from(uuid::Uuid::new_v4().as_bytes()[0]) % 200;
        link.retry_at = Some(Instant::now() + Duration::from_millis(delay));
        link.attempts = link.attempts.saturating_add(1);
        for peer in p["peers"].as_array_mut().into_iter().flatten() {
            peer["online"] = json!(false);
            peer["gatewayOnline"] = json!(false);
        }
    }
    c.notify();
}

fn register(c: &mut Core, pid: &str) {
    let mut local = c.local(pid);
    let link = c.team.links.get_mut(pid).unwrap();
    if link.fallback {
        // Old profiles sometimes include a proposed space the relay never
        // confirmed. Retry with known spaces, then trust the new directory.
        let p = &c.projects[pid];
        let known: HashSet<_> = rows(&p["credentials"]["spaces"])
            .iter()
            .chain(
                rows(&p["spaces"])
                    .iter()
                    .filter(|s| s["canEditRefs"].is_boolean()),
            )
            .map(|s| name(&s["id"]))
            .collect();
        for a in &mut local {
            if let Some(ids) = a["spaceIds"].as_array_mut() {
                ids.retain(|id| known.contains(name(id)));
            }
        }
    }
    link.register(&c.tx, resources::public_agents(local));
}

pub(super) fn tick(c: &mut Core, pid: &str) {
    let Some(link) = c.team.links.get_mut(pid) else {
        if c.projects[pid]["connectionReplaced"] != true {
            connect(c, pid);
        }
        return;
    };
    if link.socket.is_none() {
        if link.retry_at.is_some_and(|t| t <= Instant::now()) {
            connect(c, pid);
        }
        return;
    }
    if link.deadline.is_some_and(|t| t <= Instant::now())
        || link
            .creates
            .front()
            .is_some_and(|s| s.start.elapsed() >= Duration::from_secs(12))
    {
        if link.opened && !link.online && link.error.is_empty() {
            link.error = "等待项目成员列表超时，请检查协作服务和代理配置".into();
        }
        disconnect(c, pid, 1006);
        return;
    }
    if link.opened {
        register(c, pid);
    }
    if online(c, pid) {
        transport::flush(c, pid);
    }
}

pub(super) fn event(c: &mut Core, frame: &Value) {
    let Some(socket) = frame["relaySocket"].as_u64() else {
        return;
    };
    let Some(pid) = c
        .team
        .links
        .iter()
        .find(|(_, x)| x.socket == Some(socket))
        .map(|(id, _)| id.clone())
    else {
        return;
    };
    let pid = pid.as_str();
    let link = c.team.links.get_mut(pid).unwrap();
    let data = &frame["data"];
    match name(&frame["event"]) {
        "throttled" => {
            let wait = data.as_u64().unwrap_or(15).clamp(1, 300);
            // Keep a manual take-over manual. An ordinary disconnect schedules
            // a retry, which must not precede the relay's Retry-After window.
            link.error = if link.reclaiming {
                "团队服务暂时限制连接，请稍后再切回此设备。"
            } else {
                "团队服务暂时限制连接，Kude 将稍后自动重连。"
            }
            .into();
            disconnect(c, pid, 1006);
            if let Some(at) = c.team.links.get_mut(pid).and_then(|l| l.retry_at.as_mut()) {
                let jitter = u64::from(uuid::Uuid::new_v4().as_bytes()[0]);
                *at = (*at).max(Instant::now() + Duration::from_millis(wait * 1000 + jitter));
            }
        }
        "close" => disconnect(c, pid, data.as_u64().unwrap_or(1006)),
        "open" => {
            link.opened = true;
            link.registered = Value::Null;
            link.fallback = false;
            link.registrations.clear();
            link.tokens = 24.;
            link.refill = Some(Instant::now());
            link.buffered = 0;
            link.deadline = Some(Instant::now() + Duration::from_secs(15));
            register(c, pid);
        }
        "sent" => {
            link.buffered = link
                .buffered
                .saturating_sub(data.as_u64().unwrap_or(0) as usize)
        }
        "ping" if link.online => link.deadline = Some(Instant::now() + Duration::from_secs(55)),
        "message" if link.opened => {
            if link.online {
                link.deadline = Some(Instant::now() + Duration::from_secs(55));
            }
            let Ok(message) = serde_json::from_str::<Value>(name(data)) else {
                disconnect(c, pid, 1006);
                return;
            };
            match name(&message["op"]) {
                "directory" => {
                    if let Err(error) = directory(c, pid, &message) {
                        c.team.links.get_mut(pid).unwrap().error = error;
                        disconnect(c, pid, 1006);
                    }
                }
                "route" if link.online => secure::receive(c, pid, &message["data"]),
                "created" => {
                    if let Some(index) = link.creates.iter().position(|s| message["id"] == s.id) {
                        let create = link.creates.remove(index).unwrap();
                        let r = if rows(&c.projects[pid]["spaces"])
                            .iter()
                            .any(|s| s["id"] == create.id)
                        {
                            Ok(json!({"id":create.id}))
                        } else {
                            Err("请重新连接团队服务后查看空间列表".into())
                        };
                        let _ = create.tx.send(r);
                    }
                }
                "error" => {
                    let code = name(&message["code"]);
                    let error = http::reason(code);
                    if message["action"] == "space" {
                        // v1 error frames identify the action only. The relay
                        // handles space requests strictly in websocket order.
                        if let Some(create) = link.creates.pop_front() {
                            let _ = create.tx.send(Err(error.into()));
                            return;
                        }
                    }
                    link.error = error.into();
                    if message["action"] == "register" {
                        let fallback = !link.online
                            && !link.fallback
                            && matches!(code, "bad_request" | "invalid_space");
                        link.offline();
                        if fallback {
                            link.fallback = true;
                            register(c, pid);
                        }
                    }
                    c.notify();
                }
                _ => {}
            }
        }
        _ => {}
    }
}

fn merge_spaces(p: &mut Value, mut spaces: Value) {
    for space in spaces.as_array_mut().into_iter().flatten() {
        let prior = rows(&p["spaces"])
            .iter()
            .find(|old| old["id"] == space["id"]);
        let local = prior.filter(|old| old["localRefs"] == true);
        space["localRefs"] = json!(local.is_some());
        if let Some(old) = local {
            space["teamRefs"] = space["refs"].take();
            space["refs"] = old["refs"].clone();
        }
    }
    let visible: HashSet<_> = rows(&spaces).iter().map(|s| name(&s["id"])).collect();
    for agent in p["agents"].as_array_mut().into_iter().flatten() {
        if let Some(ids) = agent["spaceIds"].as_array_mut() {
            ids.retain(|id| visible.contains(name(id)));
        }
        if !rows(&agent["spaceIds"]).contains(&agent["focusSpaceId"]) {
            remove(agent, "focusSpaceId");
        }
    }
    p["spaces"] = spaces;
}

pub(super) fn directory(c: &mut Core, pid: &str, v: &Value) -> Result<(), String> {
    let mut p = c.projects[pid].clone();
    if v["projectId"] != pid || v["memberId"] != p["credentials"]["memberId"] {
        return Err(RESPONSE.into());
    }
    merge_spaces(&mut p, resources::spaces(v)?);
    p["credentials"]["git"] = resources::git(&v["git"])?;
    let mut members = vec![];
    let mut people = HashSet::new();
    for m in v["members"].as_array().ok_or(RESPONSE)? {
        if !id(&m["id"]) || !people.insert(name(&m["id"])) {
            return Err(RESPONSE.into());
        }
        members.push(
            json!({"id":m["id"],"owner":m["owner"],"isAdmin":m["isAdmin"]==true,
            "gatewayOnline":m["gatewayOnline"]==true,
            "identityId":m["identityId"].as_str().filter(|_| crate::inbound::id(&m["identityId"])),
            "guardian":m["guardian"].as_str().filter(|_| crate::inbound::id(&m["guardian"])),
            "canAssist":m["canAssist"]==true,
            "personId":m["personId"].as_str().filter(|_| crate::inbound::id(&m["personId"])),
            "deviceLabel":m["deviceLabel"].as_str().filter(|s| s.len() <= 160 && !s.contains(char::is_control)).unwrap_or("")}),
        );
    }
    if !people.contains(name(&v["memberId"])) {
        return Err(RESPONSE.into());
    }
    c.team
        .links
        .get_mut(pid)
        .unwrap()
        .channel
        .as_mut()
        .ok_or(RESPONSE)?
        .update(&c.db, &mut members, rows(&v["members"]))?;
    let me = members
        .iter()
        .find(|m| m["id"] == v["memberId"])
        .ok_or(RESPONSE)?;
    p["credentials"]["isAdmin"] = me["isAdmin"].clone();
    let transfer = &v["adminTransfer"];
    let offer = if id(&transfer["id"])
        && transfer["expires"].is_u64()
        && people.contains(name(&transfer["from"]))
        && people.contains(name(&transfer["to"]))
        && transfer["from"] != transfer["to"]
        && (transfer["from"] == me["id"] || transfer["to"] == me["id"])
    {
        json!({"id":transfer["id"],"from":transfer["from"],"to":transfer["to"],"expires":transfer["expires"]})
    } else {
        Value::Null
    };
    let mut known: HashSet<_> = rows(&p["agents"]).iter().map(|a| name(&a["id"])).collect();
    known.insert(name(&p["humanId"]));
    let mut peers = vec![];
    for a in v["agents"].as_array().ok_or(RESPONSE)? {
        if !id(&a["id"])
            || !known.insert(name(&a["id"]))
            || !people.contains(name(&a["memberId"]))
            || a["memberId"] == v["memberId"]
            || !crate::inbound::group(&a["spaceIds"], 96)
            || rows(&a["spaceIds"])
                .iter()
                .any(|id| !rows(&p["spaces"]).iter().any(|s| s["id"] == *id))
        {
            return Err(RESPONSE.into());
        }
        let paused = a["paused"] == true;
        peers.push(json!({"id":a["id"],"name":a["name"],"host":if a["host"]=="Human" {"Human"} else {"Other"},"owner":a["owner"],"role":a["role"],
            "spaceIds":a["spaceIds"],"memberId":a["memberId"],"gatewayOnline":a["gatewayOnline"]==true,
            "online":!paused && a["online"]==true,"paused":paused,"local":false}));
    }
    p["peers"] = Value::Array(peers);
    remove(&mut p, "accessBlocked");
    remove(&mut p, "connectionReplaced");
    let old = super::peers(c, pid);
    if p != c.projects[pid] {
        save(c, pid, p)?;
    }
    let link = c.team.links.get_mut(pid).unwrap();
    if me["isAdmin"] != true
        || link.members.iter().any(|old| {
            old["isAdmin"] == true
                && !members
                    .iter()
                    .any(|m| m["id"] == old["id"] && m["isAdmin"] == true)
        })
    {
        link.invite = None;
    }
    link.last_directory = v.clone();
    link.transfer = offer;
    link.members = members;
    link.online = true;
    link.reclaiming = false;
    link.fallback = false;
    link.attempts = 0;
    link.error.clear();
    link.deadline = Some(Instant::now() + Duration::from_secs(55));
    register(c, pid);
    transport::reconcile(c, pid, &old);
    c.notify();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_preserves_private_refs_and_removes_withdrawn_grants() {
        let mut p = json!({"spaces":[{"id":"a","localRefs":true,"refs":["local"]},{"id":"b"}],
            "agents":[{"id":"agent","spaceIds":["a","b"],"focusSpaceId":"b"}]});
        merge_spaces(&mut p, json!([{"id":"a","refs":["shared"]}]));
        assert_eq!(p["spaces"][0]["refs"], json!(["local"]));
        assert_eq!(p["spaces"][0]["teamRefs"], json!(["shared"]));
        assert_eq!(p["agents"][0]["spaceIds"], json!(["a"]));
        assert!(p["agents"][0].get("focusSpaceId").is_none());
    }
    #[test]
    fn registration_is_rate_limited_and_duplicate_safe() {
        let (tx, rx) = mpsc::channel();
        let mut link = Link {
            opened: true,
            socket: Some(5),
            ..Link::default()
        };
        for i in 0..30 {
            for _ in 0..2 {
                link.register(&tx, json!([{"id":i}]));
            }
        }
        assert_eq!(rx.try_iter().count(), 22);
        assert_eq!(link.registered[0]["id"], 21);
        link.registrations.clear();
        link.register(&tx, json!([{"id":29}]));
        assert_eq!(rx.try_iter().count(), 1);
    }
}
