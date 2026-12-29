fn main() {
    for dir in [
        "gateway",
        "knowledge",
        "plugins/kude",
        "plugins/catalog.mjs",
        "sdk",
        "relay",
        "desktop/launcher.mjs",
        "scripts/bundle-policy.mjs",
    ] {
        println!("cargo:rerun-if-changed=../{dir}");
    }
    let target = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("policy.js");
    let status = std::process::Command::new("node")
        .current_dir("..")
        .arg("scripts/bundle-policy.mjs")
        .arg(target)
        .status()
        .expect("build requires Node and npm ci");
    assert!(status.success(), "failed to compile desktop policy");
    tauri_build::build()
}
