// Communicate with an already running Codex instance. Never start a daemon,
// enumerate ports, resume a thread or answer a server-initiated request.

use tokio::{
    io::{join, AsyncRead, AsyncWrite},
    net::TcpStream,
    process::Child,
};
use tokio_tungstenite::{client_async_with_config, WebSocketStream};

const LIMIT: usize = 1_048_576;
trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<S: AsyncRead + AsyncWrite + Unpin + Send> Stream for S {}
pub(crate) struct Rpc {
    socket: WebSocketStream<Box<dyn Stream>>,
    _proxy: Option<Child>,
}
impl Rpc {
    async fn handshake(address: &str, io: Box<dyn Stream>, proxy: Option<Child>) -> Option<Self> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(LIMIT))
            .max_frame_size(Some(LIMIT));
        let (socket, _) = client_async_with_config(address, io, Some(config))
            .await
            .ok()?;
        Some(Self {
            socket,
            _proxy: proxy,
        })
    }
    pub(crate) async fn connect(address: &str) -> Option<Self> {
        if !loopback(address) {
            return None;
        }
        let tcp = TcpStream::connect(address.strip_prefix("ws://")?)
            .await
            .ok()?;
        Self::handshake(address, Box::new(tcp), None).await
    }
    pub(crate) async fn proxy(mut cmd: Command) -> Option<Self> {
        let mut child = cmd
            .args(["app-server", "proxy"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        // The proxy relays raw WebSocket bytes, including the upgrade handshake.
        let io = join(child.stdout.take()?, child.stdin.take()?);
        Self::handshake("ws://localhost/", Box::new(io), Some(child)).await
    }
    async fn send(&mut self, value: Value) -> Option<()> {
        self.socket
            .send(Message::Text(value.to_string().into()))
            .await
            .ok()
    }
    async fn read(&mut self) -> Option<Value> {
        loop {
            let frame = self.socket.next().await?.ok()?;
            if frame.is_close() {
                return None;
            }
            if frame.is_text() || frame.is_binary() {
                return serde_json::from_slice(&frame.into_data()).ok();
            }
        }
    }
    pub(crate) async fn request(&mut self, id: u32, method: &str, params: Value) -> Option<Value> {
        self.send(json!({"id":id,"method":method,"params":params}))
            .await?;
        loop {
            let response = self.read().await?;
            if response["id"] == id && response.get("method").is_none() {
                return Some(response);
            }
        }
    }
    pub(crate) async fn init(&mut self) -> Option<Value> {
        let reply = self
            .request(
                1,
                "initialize",
                json!({"clientInfo":{"name":"kude_live_probe","version":"1"}}),
            )
            .await?;
        if !reply["result"].is_object() {
            return None;
        }
        self.send(json!({"method":"initialized","params":{}}))
            .await?;
        Some(reply)
    }
    async fn contains(&mut self, id: &str) -> Option<()> {
        let mut params = json!({"limit":100});
        for seq in 2..=17 {
            let reply = self
                .request(seq, "thread/loaded/list", params.clone())
                .await?;
            let result = &reply["result"];
            if result["data"].as_array()?.iter().any(|x| x == id) {
                return Some(());
            }
            let cursor = result["nextCursor"].as_str().filter(|s| !s.is_empty())?;
            params["cursor"] = json!(cursor);
        }
        None
    }
}

pub(crate) async fn loaded(address: &str, id: &str) -> Option<()> {
    let mut rpc = Rpc::connect(address).await?;
    rpc.init().await?;
    rpc.contains(id).await
}
