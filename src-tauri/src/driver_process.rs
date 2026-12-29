//! One isolated process per trusted external SDK driver. The parent only
//! accepts keyed responses. A driver cannot issue privileged gateway calls.
use base64::{engine::general_purpose::STANDARD, Engine};
use rquickjs::{Context, Module};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
};

const MAX: u64 = 2 * 1024 * 1024;
struct Driver {
    child: Child,
    send: mpsc::SyncSender<Value>,
}
impl Drop for Driver {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
#[derive(Default)]
pub struct Pool(HashMap<u64, Driver>);

fn frame(reader: &mut impl BufRead) -> Option<Value> {
    let mut bytes = vec![];
    if reader.take(MAX + 1).read_until(b'\n', &mut bytes).ok()? as u64 > MAX {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}
fn pipe(rx: mpsc::Receiver<Value>, mut writer: impl Write) {
    for data in rx {
        if writeln!(writer, "{data}")
            .and_then(|_| writer.flush())
            .is_err()
        {
            break;
        }
    }
}
impl Pool {
    fn spawn(id: u64, events: mpsc::Sender<Value>) -> io::Result<Driver> {
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.env_clear()
            .arg("--driver-stdio")
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(home) = dirs::home_dir() {
            cmd.current_dir(home);
        }
        for key in [
            "SystemRoot",
            "WINDIR",
            "PATH",
            "PATHEXT",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "HOME",
            "LOCALAPPDATA",
            "APPDATA",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "XDG_RUNTIME_DIR",
            "XDG_CONFIG_HOME",
        ] {
            if let Some(s) = std::env::var_os(key) {
                cmd.env(key, s);
            }
        }
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take().unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let (send, rx) = mpsc::sync_channel(64);
        thread::spawn(move || pipe(rx, stdin));
        thread::spawn(move || {
            while let Some(payload) = frame(&mut stdout) {
                if !payload["key"].is_u64() || !payload["ok"].is_boolean() {
                    break;
                }
                if events
                    .send(json!({"driverReply":id,"payload":payload}))
                    .is_err()
                {
                    return;
                }
            }
            let _ = events.send(json!({"driverReply":id}));
        });
        Ok(Driver { child, send })
    }
    pub fn handle(&mut self, writer: &mpsc::Sender<Value>, data: &Value) {
        let Some(id) = data["id"].as_u64() else {
            return;
        };
        let item = &data["payload"];
        if item.is_null() {
            self.0.remove(&id);
            return;
        }
        if item["method"] == "init" && !self.0.contains_key(&id) {
            if let Ok(child) = Self::spawn(id, writer.clone()) {
                self.0.insert(id, child);
            }
        }
        if !self
            .0
            .get(&id)
            .is_some_and(|d| d.send.try_send(item.clone()).is_ok())
        {
            self.0.remove(&id);
            let _ = writer.send(json!({"driverReply":id}));
        }
    }
}
pub fn load(context: &Context, data: &Value) -> Result<(), String> {
    let source = STANDARD
        .decode(data["source"].as_str().ok_or("missing driver")?)
        .map_err(|_| "invalid driver")?;
    if source.len() > 1024 * 1024 {
        return Err("invalid driver".into());
    }
    context.with(|ctx|{
        let initialize=||->rquickjs::Result<()>{
            for (name,keys) in [
                ("crypto","createHash,createHmac,randomUUID,randomBytes,timingSafeEqual"),
                ("path","join,resolve,basename,dirname,extname,posix,win32,isAbsolute,delimiter"),
                ("fs","statSync,readFileSync,writeFileSync,mkdirSync,rmSync,unlinkSync,existsSync"),
                ("fs/promises","lstat,stat,open,readFile,writeFile,realpath,readdir,unlink,mkdir,rmdir,mkdtemp"),
                ("os","homedir,tmpdir"),("util","promisify"),("child_process","execFile"),
                ("events","EventEmitter,once"),("timers/promises","setTimeoutPromise"),
            ]{
                let names=if name=="timers/promises"{"setTimeoutPromise:setTimeout"}else{keys};
                let module=Module::declare(ctx.clone(),format!("node:{name}"),format!("export const {{{names}}}=globalThis.driverBindings"))?;
                let (_,promise)=module.eval()?;
                promise.finish::<()>()?;
            }
            let module=Module::declare(ctx.clone(),"driver.mjs",source)?;
            let (module,ready)=module.eval()?;
            ready.finish::<()>()?;
            let process:rquickjs::Object=ctx.globals().get("process")?;
            process.set("kudeModule",module.namespace()?)?;
            Ok(())
        };
        initialize().map_err(|e|e.to_string())
    })
}
pub fn run() -> i32 {
    let (tx, rx) = mpsc::channel();
    let (send, out) = mpsc::channel();
    let output = thread::spawn(move || pipe(out, io::stdout().lock()));
    thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Some(data) = frame(&mut input) {
            if tx.send(data).is_err() {
                break;
            }
        }
    });
    let result = thread::Builder::new()
        .stack_size(12 * 1024 * 1024)
        .spawn(move || {
            crate::engine::execute(std::env::vars().collect(), 0, String::new(), rx, send)
        });
    let ok = result.is_ok_and(|h| matches!(h.join(), Ok(Ok(()))));
    let _ = output.join();
    if ok {
        0
    } else {
        1
    }
}
