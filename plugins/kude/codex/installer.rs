const FOLDER: &str = "codex";
const MANIFEST_PATH: &str = "plugins/kude/.codex-plugin/plugin.json";
const PACKAGE_NAME: &str = "kude";
const FILES: &[&str] = &[
    "plugins/kude/skills/dig/SKILL.md",
    "plugins/kude/skills/find/SKILL.md",
    "plugins/kude/skills/update/SKILL.md",
    "plugins/kude/skills/handoff/SKILL.md",
    "plugins/kude/README.md",
    "plugins/kude/kude-host.exe",
    "plugins/kude/LICENSE",
    "plugins/kude/.mcp.json",
    "plugins/kude/tools.json",
    ".agents/plugins/marketplace.json",
    "plugins/kude/assets/icon.png",
    "plugins/kude/.codex-plugin/plugin.json",
];
fn executable() -> Option<PathBuf> {
    crate::transports::codex_program()
}
const LIST: &[&str] = &["plugin", "list", "--marketplace", SOURCE, "--json"];
fn installed(data: &Value) -> &Value {
    &data["installed"]
}
fn marketplaces(data: &Value) -> &Value {
    &data["marketplaces"]
}
fn origin(data: &Value) -> Option<&str> {
    data["root"].as_str()
}
impl Client {
    fn configure(&self, _cmd: &mut Command) -> Result<(), String> {
        Ok(())
    }
    async fn add_source(&self, path: &str) -> Result<(), String> {
        self.call(&["plugin", "marketplace", "add", path]).await?;
        Ok(())
    }
    async fn activate(&self, _current: &Value, source: &Path) -> Result<(), String> {
        use crate::live::Rpc;
        use tokio::time::timeout;
        let home = if self.isolated {
            self.cwd.join(FOLDER)
        } else {
            env::var_os("CODEX_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| dirs::home_dir().map(|d| d.join(".codex")))
                .ok_or(IO)?
        };
        let address = env::var("TANDEM_CODEX_APP_SERVER").unwrap_or_default();
        let open = async {
            let mut rpc = if address.is_empty() {
                Rpc::proxy(self.command().ok()?).await?
            } else {
                Rpc::connect(&address).await?
            };
            let hello = rpc.init().await?;
            Some((rpc, hello))
        };
        let connected = timeout(Duration::from_secs(3), open).await.ok().flatten();
        if let Some((mut rpc, hello)) = connected {
            if !same_profile(&home, &hello) {
                return Err(
                    "运行中的 Codex 使用了不同的用户目录。请核对 Codex 配置后重试。".into(),
                );
            }
            // Only this request installs the extension. Never repeat an ambiguous
            // write through the CLI: it can detach the newly loaded plugin.
            let params = json!({"marketplacePath":source.join(".agents/plugins/marketplace.json"),"pluginName":PACKAGE_NAME});
            let reply = timeout(
                Duration::from_secs(40),
                rpc.request(2, "plugin/install", params),
            )
            .await
            .ok()
            .flatten();
            match install_result(reply.as_ref())? {
                true => return Ok(()),
                false => {} // the server explicitly does not implement plugin/install
            }
        } else if !address.is_empty() {
            return Err("无法连接指定的 Codex 实例。请确认该实例正在运行，再重试。".into());
        }
        // Desktop builds without a shared control endpoint can still use
        // the native installer. Existing threads must verify their own tools.
        self.call(&["plugin", "add", KEY]).await?;
        Ok(())
    }
}

fn same_profile(expected: &Path, hello: &Value) -> bool {
    let Some(reported) = hello["result"]["codexHome"].as_str() else {
        return false;
    };
    let actual = Path::new(reported);
    if !matches!(actual.components().next(),Some(std::path::Component::Prefix(d)) if matches!(d.kind(),std::path::Prefix::Disk(_)))
        || !actual.is_absolute()
        || !expected.is_absolute()
    {
        return false;
    }
    matches!((fs::canonicalize(expected),fs::canonicalize(actual)),(Ok(a),Ok(b)) if a == b && a.is_dir())
}

fn install_result(response: Option<&Value>) -> Result<bool, String> {
    match response {
        Some(v) if v["error"]["code"] == -32601 && v.get("result").is_none() => Ok(false),
        Some(v) if !v["error"].is_null() => {
            Err("Codex 未能安装 Kude。请保存工作并退出 Codex，再检查插件版本后重试。".into())
        }
        Some(v) if v["result"].is_object() => Ok(true),
        _ => Err("尚未收到 Codex 的安装结果。请先重新检查插件版本，避免重复安装。".into()),
    }
}

#[cfg(test)]
mod install_tests {
    use super::*;
    #[test]
    fn only_unsupported_methods_allow_cli_retry() {
        assert!(!install_result(Some(&json!({"error":{"code":-32601}}))).unwrap());
        assert!(install_result(Some(&json!({"result":{}}))).unwrap());
        assert!(install_result(None).is_err());
        for reply in [
            json!({}),
            json!({"error":{"code":-32000}}),
            json!({"result":{},"error":{"code":-32601}}),
        ] {
            assert!(install_result(Some(&reply)).is_err());
        }
    }
    #[test]
    fn validates_the_server_home_before_install() {
        let here = env::current_dir().unwrap();
        let hello = json!({"result":{"codexHome":here}});
        assert!(same_profile(&here, &hello));
        assert!(!same_profile(here.parent().unwrap(), &hello));
        assert!(!same_profile(&here, &json!({"result":{"codexHome":"."}})));
        assert!(!same_profile(&here, &json!({"result":{}})));
    }
}
