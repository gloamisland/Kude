use std::{fs, path::PathBuf};
fn main() {
    // Only bundled, source-controlled policies can grant a desktop capability.
    let root = PathBuf::from("../plugins/kude");
    // Avoid rebuilding the desktop when only a plugin binary or source changes.
    println!("cargo:rerun-if-changed=build.rs");
    let mut dirs = fs::read_dir(root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect::<Vec<_>>();
    dirs.sort();
    let mut output = String::from("vec![");
    for dir in dirs {
        let policy = dir.join("desktop.json");
        if !policy.is_file() {
            continue;
        }
        println!("cargo:rerun-if-changed={}", policy.display());
        println!(
            "cargo:rerun-if-changed={}",
            dir.join("plugin.json").display()
        );
        let manifest = fs::read_to_string(dir.join("plugin.json")).unwrap();
        let desktop = fs::read_to_string(policy).unwrap();
        output.push_str(&format!("({manifest:?},{desktop:?}),"));
    }
    output.push(']');
    fs::write(
        PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("policies.rs"),
        output,
    )
    .unwrap();
    tauri_build::build()
}
