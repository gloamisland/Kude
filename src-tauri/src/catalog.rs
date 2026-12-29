use serde_json::{json, Value};
fn merge(v: &mut Value, b: Value) {
    if let (Some(dst), Value::Object(src)) = (v.as_object_mut(), b) {
        dst.extend(src)
    }
}
// Compiled, trusted policies only. Never read executable, installer, or
// launcher capabilities from the project's imported plugin manifests.
pub(crate) fn packaged() -> &'static [Value] {
    static CATALOG: std::sync::LazyLock<Vec<Value>> = std::sync::LazyLock::new(|| {
        let entries: Vec<(&str, &str)> = include!(concat!(env!("OUT_DIR"), "/policies.rs"));
        entries
            .into_iter()
            .map(|(m, d)| {
                let mut v: Value = serde_json::from_str(m).expect("bundled plugin");
                merge(
                    &mut v,
                    serde_json::from_str(d).expect("bundled desktop policy"),
                );
                v["builtin"] = json!(true);
                v.as_object_mut().unwrap().remove("presentation");
                v
            })
            .collect()
    });
    &CATALOG
}
pub(crate) fn packaged_by_id(id: &str) -> Option<&'static Value> {
    packaged().iter().find(|p| p["id"] == id)
}

// Manual MCP connections predate plugin IDs. Resolve their host only against
// trusted policies, never against a label or command supplied by a project.
#[allow(dead_code)]
pub(crate) fn manual(host: &str) -> Option<&'static Value> {
    if host.is_empty() || host == "Other" {
        return None;
    }
    packaged()
        .iter()
        .find(|p| p["host"] == host && p["manualEnvironment"].is_array())
}
#[allow(dead_code)]
pub(crate) fn thread_host(host: &str) -> bool {
    manual(host).is_some_and(|p| p["identity"] == "thread")
}
