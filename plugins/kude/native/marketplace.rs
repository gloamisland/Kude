// Marketplace hosts supply their own native command syntax and response mapping.
const KEY: &str = "kude@kude-local";
const SOURCE: &str = "kude-local";
impl Client {
    async fn manage(
        &self,
        source: &Path,
        base: &Path,
        available: &str,
        install: bool,
    ) -> Result<Value, String> {
        if install {
            self.install(source, base, available).await
        } else {
            self.status(available).await
        }
    }
    async fn list(&self, market: bool) -> Result<Value, String> {
        let bytes = self
            .call(if market {
                &["plugin", "marketplace", "list", "--json"]
            } else {
                LIST
            })
            .await?;
        serde_json::from_slice(&bytes).map_err(|_| CLI.into())
    }
    async fn status(&self, available: &str) -> Result<Value, String> {
        let data = self.list(false).await?;
        let rows = installed(&data);
        let current = rows
            .as_array()
            .ok_or(CLI)?
            .iter()
            .find(|p| p["id"] == KEY || p["pluginId"] == KEY);
        let Some(p) = current else {
            return Ok(json!({"state":"absent","available":available}));
        };
        let v = p["version"].as_str().ok_or(CLI)?;
        let state = if p["enabled"] == false {
            "disabled"
        } else if semver(v).ok_or(CLI)? < semver(available).ok_or(CLI)? {
            "update"
        } else {
            "installed"
        };
        Ok(json!({"state":state,"version":v,"available":available}))
    }
    async fn install(&self, source: &Path, base: &Path, available: &str) -> Result<Value, String> {
        let current = self.status(available).await?;
        if current["state"] == "installed" || current["state"] == "disabled" {
            return Ok(current);
        }
        let market = self.list(true).await?;
        let entries = marketplaces(&market);
        let existing = entries
            .as_array()
            .ok_or(CLI)?
            .iter()
            .find(|e| e["name"] == SOURCE);
        if let Some(entry) = existing {
            let origin = origin(entry).ok_or(CONFLICT)?;
            let linked = fs::canonicalize(origin).map_err(|_| CONFLICT)?;
            if linked != fs::canonicalize(base.join(self.host.folder())).map_err(|_| CONFLICT)? {
                return Err(CONFLICT.into());
            }
        }
        let dest = place(source, base, self.host)?;
        if existing.is_none() {
            let path = dest.to_str().ok_or(IO)?;
            self.add_source(path).await?;
        }
        self.activate(&current, &dest).await?;
        let final_status = self.status(available).await?;
        if final_status["state"] != "installed" && final_status["state"] != "disabled" {
            return Err("安装后未检测到新版本。请重新加载插件，再检查版本。".into());
        }
        Ok(final_status)
    }
}
