const FOLDER: &str = "codex";
const MANIFEST_PATH: &str = "plugins/kude/.codex-plugin/plugin.json";
const PACKAGE_NAME: &str = "kude";
const FILES: &[&str] = &[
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
    let files:&[&str]=&["codex.exe","node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe"];
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|d| d.is_absolute() && !d.to_string_lossy().starts_with(r"\\"))
        .flat_map(|dir| files.iter().map(move |file| dir.join(file)))
        .find(|p| p.is_file())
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
    async fn activate(&self, _current: &Value) -> Result<(), String> {
        self.call(&["plugin", "add", KEY]).await?;
        Ok(())
    }
}
