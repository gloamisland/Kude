//! Desktop manages consent and concurrency. Host-specific setup lives in the adapter.
use crate::{service::Reply, Paths};
// The desktop event bridge is limited to UI entries shipped with Kude.
// All package operations use the same driver store, lock and protocol.
pub async fn handle(paths: Paths, id: &str, op: &str) -> Reply {
    crate::catalog::packaged_by_id(id)
        .filter(|p| p["installer"].is_string())
        .ok_or("不支持此扩展")?;
    let id = id.to_owned();
    let method = op.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let db = crate::store::open(&paths.home).map_err(|_| "无法读取本机插件设置")?;
        let installed = crate::packages::load(&db)?;
        let record = installed.get(&id).ok_or("请先安装本机驱动")?;
        drop(db);
        crate::driver_process::extension(&paths.home, record, &method)
    })
    .await
    .map_err(|_| "插件管理暂不可用".to_string())?
}
