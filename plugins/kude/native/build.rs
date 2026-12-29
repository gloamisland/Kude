use std::{env, fs, path::PathBuf};
fn main() {
    let name = env::var("CARGO_PKG_NAME").unwrap();
    println!("cargo:rustc-check-cfg=cfg(host, values(\"codex\", \"claude\", \"deepseek\"))");
    println!(
        "cargo:rustc-cfg=host=\"{}\"",
        name.strip_prefix("kude-").unwrap()
    );
    println!("cargo:rerun-if-env-changed=KUDE_DRIVER_ASSETS");
    println!("cargo:rerun-if-changed=plugin.json");
    println!("cargo:rerun-if-changed=desktop.json");
    let mut assets = String::from("&[");
    if let Some(dir) = env::var_os("KUDE_DRIVER_ASSETS") {
        let folder = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
        let dir = PathBuf::from(dir)
            .join(folder.file_name().unwrap())
            .canonicalize()
            .unwrap();
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut stack = vec![dir.clone()];
        while let Some(folder) = stack.pop() {
            let mut paths = fs::read_dir(folder)
                .unwrap()
                .map(|p| p.unwrap().path())
                .collect::<Vec<_>>();
            paths.sort();
            for path in paths {
                assert!(!path.is_symlink());
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                let rel = path
                    .strip_prefix(&dir)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/");
                assets.push_str(&format!("({rel:?},include_bytes!({path:?})),"));
            }
        }
    }
    assets.push(']');
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        assets,
    )
    .unwrap();
}
