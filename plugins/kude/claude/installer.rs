const FOLDER: &str = "claude";
const MANIFEST_PATH: &str = "plugins/kude/.claude-plugin/plugin.json";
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
    ".claude-plugin/marketplace.json",
    "plugins/kude/.claude-plugin/icon.png",
    "plugins/kude/hooks/hooks.json",
    "plugins/kude/.claude-plugin/plugin.json",
];
fn executable() -> Option<PathBuf> {
    let files: &[&str] = &[
        "claude.exe",
        "node_modules/@anthropic-ai/claude-code/bin/claude.exe",
    ];
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|d| d.is_absolute() && !d.to_string_lossy().starts_with(r"\\"))
        .flat_map(|dir| files.iter().map(move |file| dir.join(file)))
        .find(|p| p.is_file())
}
const LIST: &[&str] = &["plugin", "list", "--json"];
fn installed(data: &Value) -> &Value {
    data
}
fn marketplaces(data: &Value) -> &Value {
    data
}
fn origin(data: &Value) -> Option<&str> {
    data["path"].as_str()
}
impl Client {
    fn configure(&self, _cmd: &mut Command) -> Result<(), String> {
        Ok(())
    }
    async fn add_source(&self, path: &str) -> Result<(), String> {
        self.call(&["plugin", "marketplace", "add", path, "--scope", "user"])
            .await?;
        Ok(())
    }
    async fn activate(&self, current: &Value, _source: &Path) -> Result<(), String> {
        let action = if current["state"] == "update" {
            "update"
        } else {
            "install"
        };
        self.call(&["plugin", action, KEY, "--scope", "user"])
            .await?;
        Ok(())
    }
}
