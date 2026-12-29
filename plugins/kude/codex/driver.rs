// This binary only accepts the identity of this package.
const MANIFEST: &str = include_str!("plugin.json");
const POLICY: &str = include_str!("desktop.json");
include!("../native/main.rs");
