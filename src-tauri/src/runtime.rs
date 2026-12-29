// Preserve existing update channels. Both use the same native gateway.
pub fn is_lite(root: &std::path::Path) -> bool {
    root.join("resources/app/lite-edition").is_file()
}
