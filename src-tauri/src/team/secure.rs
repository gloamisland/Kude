//! One local NaCl box key per project enrollment. No relay credential is
//! key material. The relay may route envelopes but never receives the secret.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use crypto_box::{aead::Aead, PublicKey, SalsaBox, SecretKey};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
const FAILURE: &str = "无法打开本机加密凭据。请使用原 Windows 用户，或重新关联设备。";
const DOMAIN: &str = "kude/route/1";
const INVALID: &str = "未能验证消息，已拒收。请在项目设置中核对设备指纹。";
pub(super) struct Channel {
    project: String,
    device: String,
    secret: SecretKey,
    pub key: String,
    pub strict: bool,
    peers: HashMap<String, PublicKey>,
}
fn fingerprint(key: &str) -> String {
    digest(key)
}
fn decode(key: &str) -> Option<[u8; 32]> {
    if key.len() != 43 {
        return None;
    }
    B64.decode(key).ok()?.try_into().ok()
}
impl Channel {
    fn new(project: &str, device: &str, secret: SecretKey, strict: bool) -> Self {
        let key = B64.encode(secret.public_key().as_bytes());
        Self {
            project: project.into(),
            device: device.into(),
            secret,
            key,
            strict,
            peers: HashMap::new(),
        }
    }
    pub fn load(db: &Connection, home: &Path, pid: &str, device: &str) -> Result<Self, String> {
        let stored: Option<(String, bool)> = db
            .query_row(
                "SELECT secret,strict_mode FROM relay_box_keys WHERE project=? AND device=?",
                params![pid, device],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| FAILURE)?;
        let (bytes, strict) = if let Some((s, strict)) = stored {
            let opened = crate::vault::open(&s, home)?;
            (decode(&opened).ok_or(FAILURE)?, strict)
        } else {
            let mut bytes = [0u8; 32];
            getrandom::fill(&mut bytes).map_err(|_| FAILURE)?;
            let s = crate::vault::seal(&B64.encode(bytes))?;
            db.execute(
                "INSERT INTO relay_box_keys(project,device,secret) VALUES(?,?,?)",
                params![pid, device, s],
            )
            .map_err(|_| FAILURE)?;
            (bytes, false)
        };
        Ok(Self::new(pid, device, SecretKey::from(bytes), strict))
    }
    // Directory keys are hints. Bind the first valid key and never silently
    // replace it, even after reconnect, role changes or an empty directory.
    pub fn update(
        &mut self,
        db: &Connection,
        members: &mut [Value],
        wire: &[Value],
    ) -> Result<(), String> {
        let mut peers = HashMap::new();
        let tx = db.unchecked_transaction().map_err(|_| FAILURE)?;
        for (m, w) in members.iter_mut().zip(wire) {
            let id = name(&m["id"]).to_owned();
            let key = name(&w["boxKey"]);
            if id == self.device {
                if key != self.key {
                    return Err(
                        "团队服务未确认本机加密密钥。请升级 Kude Relay，消息仍在本机。".into(),
                    );
                }
                m["fingerprint"] = json!(fingerprint(key));
                m["protection"] = json!("self");
                m["requireVerified"] = json!(self.strict);
                continue;
            }
            let args = params![self.project, self.device, id];
            let stored:Option<(String,bool)>=tx.query_row("SELECT public_key,verified FROM relay_box_pins WHERE project=? AND device=? AND peer=?",args,|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|_|FAILURE)?;
            if let Some((pinned, _)) = &stored {
                m["fingerprint"] = json!(fingerprint(pinned));
            }
            if m["gatewayOnline"] != true {
                m["protection"] = json!("offline");
                continue;
            }
            let Some(bytes) = decode(key) else {
                m["protection"] = json!("unsupported");
                continue;
            };
            if key == self.key
                || x25519_dalek::x25519(self.secret.to_bytes(), bytes) == [0; 32]
                || stored.as_ref().is_some_and(|(old, _)| old != key)
            {
                m["protection"] = json!("changed");
                continue;
            }
            if stored.is_none() {
                tx.execute(
                    "INSERT INTO relay_box_pins(project,device,peer,public_key) VALUES(?,?,?,?)",
                    params![self.project, self.device, id, key],
                )
                .map_err(|_| FAILURE)?;
            }
            let verified = stored.is_some_and(|x| x.1);
            m["fingerprint"] = json!(fingerprint(key));
            let blocked = self.strict && !verified;
            m["protection"] = json!(if verified {
                "verified"
            } else if blocked {
                "unverified"
            } else {
                "ready"
            });
            if !blocked {
                peers.insert(id, PublicKey::from(bytes));
            }
        }
        tx.commit().map_err(|_| FAILURE)?;
        self.peers = peers;
        Ok(())
    }
    pub fn allows(&self, peer: &str) -> bool {
        self.peers.contains_key(peer)
    }
    pub fn seal(&self, to: &str, p: &Value) -> Option<Value> {
        let peer = self.peers.get(to)?;
        let inner = json!([DOMAIN, self.project, self.device, to, p]);
        let bytes = serde_json::to_vec(&inner).ok()?;
        let mut nonce = [0u8; 24];
        getrandom::fill(&mut nonce).ok()?;
        let sealed = SalsaBox::new(peer, &self.secret)
            .encrypt((&nonce).into(), bytes.as_slice())
            .ok()?;
        Some(
            json!({"v":1,"type":p["type"],"from":p["from"],"to":p["to"],"spaceId":p["spaceId"],
            "box":B64.encode([nonce.as_slice(),&sealed].concat())}),
        )
    }
    pub fn open(&self, w: &Value) -> Option<Value> {
        if w["v"] != 1 || w["projectId"] != self.project {
            return None;
        }
        let peer = self.peers.get(name(&w["memberId"]))?;
        let s = w["box"].as_str()?;
        if !(55..=126000).contains(&s.len()) {
            return None;
        }
        let raw = B64.decode(s).ok()?;
        let (nonce, body) = raw.split_at_checked(24)?;
        let plain = SalsaBox::new(peer, &self.secret)
            .decrypt(nonce.into(), body)
            .ok()?;
        let mut inner = serde_json::from_slice::<Value>(&plain).ok()?;
        if inner.as_array()?.len() != 5
            || inner[0] != DOMAIN
            || inner[1] != self.project
            || inner[2] != w["memberId"]
            || inner[3] != self.device
        {
            return None;
        }
        let mut p = inner[4].take();
        if !p.is_object()
            || ["from", "to", "type", "spaceId"]
                .iter()
                .any(|&k| p[k] != w[k])
        {
            return None;
        }
        p["memberId"] = w["memberId"].clone();
        p["projectId"] = json!(self.project);
        Some(p)
    }
}

pub(super) fn receive(c: &mut Core, pid: &str, w: &Value) {
    let link = c.team.links.get_mut(pid).unwrap();
    if link
        .members
        .iter()
        .any(|m| m["id"] == w["memberId"] && m["protection"] == "unverified")
    {
        // Expected in verified-only mode. Don't misreport it as damaged data.
        return;
    }
    let Some(packet) = link.channel.as_ref().and_then(|x| x.open(w)) else {
        if link.error != INVALID {
            link.error = INVALID.into();
            c.notify()
        }
        return;
    };
    if link.error == INVALID {
        link.error.clear();
    }
    transport::receive(c, pid, &packet);
}

pub(super) fn control(c: &mut Core, pid: &str, d: &Value) -> Reply {
    let link = c
        .team
        .links
        .get_mut(pid)
        .filter(|l| l.online)
        .ok_or("请先连接团队服务")?;
    let channel = link.channel.as_mut().ok_or(FAILURE)?;
    if d["memberId"] != channel.device {
        return Err("请确认当前设备".into());
    }
    let count = match name(&d["mode"]) {
        "verify" | "unverify" => {
            let verify = d["mode"] == "verify";
            let peer = link
                .members
                .iter()
                .find(|m| {
                    m["id"] == d["peer"]
                        && m["gatewayOnline"] == true
                        && (if verify {
                            matches!(name(&m["protection"]), "ready" | "unverified")
                        } else {
                            m["protection"] == "verified"
                        })
                        && m["fingerprint"].is_string()
                        && m["fingerprint"] == d["fingerprint"]
                })
                .ok_or("设备已变化，请重新核对指纹")?;
            c.db.execute(
                "UPDATE relay_box_pins SET verified=? WHERE project=? AND device=? AND peer=?",
                params![verify, pid, channel.device, name(&peer["id"])],
            )
        }
        "policy" => {
            let strict = d["strict"]
                .as_bool()
                .ok_or("请选择是否仅信任已核对的设备")?;
            c.db.execute(
                "UPDATE relay_box_keys SET strict_mode=? WHERE project=? AND device=?",
                params![strict, pid, channel.device],
            )
        }
        _ => return Err("未知设备操作".into()),
    }
    .map_err(|_| "无法保存消息保护设置，请检查本机数据目录")?;
    if count != 1 {
        return Err("当前设备记录已变化，请重新连接团队服务".into());
    }
    if let Some(strict) = d["strict"].as_bool().filter(|_| d["mode"] == "policy") {
        channel.strict = strict;
    }
    channel.peers.clear();
    let directory = link.last_directory.clone();
    socket::directory(c, pid, &directory)?;
    ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };

    #[test]
    fn js_and_rust_open_each_others_boxes_only_for_the_intended_route() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../../gateway/schema.sql"))
            .unwrap();
        let mut a = Channel::load(&db, Path::new("."), "p", "a").unwrap();
        let b = Channel::load(&db, Path::new("."), "p", "b").unwrap();
        let key = a.key.clone();
        assert_eq!(
            key,
            Channel::load(&db, Path::new("."), "p", "a").unwrap().key
        );
        let mut people = vec![
            json!({"id":"a","gatewayOnline":true}),
            json!({"id":"b","gatewayOnline":true}),
        ];
        let mut wire = vec![json!({"boxKey":key}), json!({"boxKey":b.key})];
        a.update(&db, &mut people, &wire).unwrap();
        let packet = json!({"type":"message","from":"x","to":"y","spaceId":"s","message":{"body":"密文联调","fileText":"file text"}});
        let mut w = a.seal("b", &packet).unwrap();
        assert!(!w.to_string().contains("密文联调"));
        w["projectId"] = json!("p");
        w["memberId"] = json!("a");
        let mut js=Command::new("node").creation_flags(0x08000000)
       .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
       .args(["--input-type=module","-e",r#"
          import {createBox} from './relay/box.mjs'
          import {readFileSync} from 'node:fs'
          import assert from 'node:assert/strict'
          const [secret,key,w]=JSON.parse(readFileSync(0,'utf8'))
          const b=createBox({projectId:'p',memberId:'b'},Buffer.from(secret,'base64url'))
          b.update([{id:'a',boxKey:key,gatewayOnline:true},{id:'b',boxKey:b.key,gatewayOnline:true}])
          assert.equal(b.open(w).message.body,'密文联调')
          assert.equal(b.open(w).message.fileText,'file text')
          const reply=b.seal('a',{type:'receipt',spaceId:'s',from:'y',to:'x',id:'read-me',read:true})
          process.stdout.write(JSON.stringify({...reply,projectId:'p',memberId:'b'}))
       "#]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        js.stdin
            .take()
            .unwrap()
            .write_all(
                &serde_json::to_vec(&json!([B64.encode(b.secret.to_bytes()), key, w])).unwrap(),
            )
            .unwrap();
        let result = js.wait_with_output().unwrap();
        assert!(result.status.success());
        let r: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(a.open(&r).unwrap()["id"], "read-me");
        for field in [
            "projectId",
            "memberId",
            "from",
            "to",
            "type",
            "spaceId",
            "box",
        ] {
            let mut altered = r.clone();
            altered[field] = json!("other");
            assert!(a.open(&altered).is_none());
        }
        let mut altered = r.clone();
        let mut cipher = B64.decode(name(&altered["box"])).unwrap();
        cipher[35] ^= 1;
        altered["box"] = json!(B64.encode(cipher));
        assert!(a.open(&altered).is_none());
        let alternate = Channel::load(&db, Path::new("."), "p", "c").unwrap();
        wire[1]["boxKey"] = json!(alternate.key);
        a.update(&db, &mut people, &wire).unwrap();
        assert_eq!(people[1]["protection"], "changed");
        assert!(a.open(&r).is_none());
        assert!(a.seal("b", &packet).is_none());
        wire[1]["boxKey"] = json!(b.key);
        a.strict = true;
        a.update(&db, &mut people, &wire).unwrap();
        assert_eq!(people[1]["protection"], "unverified");
        assert!(a.seal("b", &packet).is_none());
    }
}
