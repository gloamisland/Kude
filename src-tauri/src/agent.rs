pub fn proof(key: &str, id: &str) -> String {
    use hmac::{Hmac, Mac};
    let mut mac =
        Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts any key length");
    mac.update(id.as_bytes());
    format!("{:x}", mac.finalize().into_bytes())
}
