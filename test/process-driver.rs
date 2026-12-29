//! Test-only, self-contained stdio fixture. Writes only into its temporary driver directory.
use std::io::{self, BufRead, Write};
fn main() {
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let method = line
            .split("\"method\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        if method == "init" {
            assert!(line.contains("\"protocol\":1") && !line.contains("\"paths\":"));
            continue;
        }
        let key = line
            .split("\"key\":")
            .nth(1)
            .unwrap()
            .split(',')
            .next()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        let result = match method {
            "extension-check" if !std::path::Path::new("active").is_file() => {
                r#"{"state":"missing"}"#
            }
            "extension-install" | "extension-check" => {
                std::fs::write("active", "1").unwrap();
                r#"{"state":"installed","ignored":"private"}"#
            }
            "extension-uninstall" => {
                std::fs::remove_file("active").unwrap();
                r#"{"state":"missing"}"#
            }
            "openSession" | "resumeSession" => "true",
            "instance" => {
                writeln!(
                    stdout,
                    "{{\"key\":{key},\"ok\":true,\"result\":{}}}",
                    std::process::id()
                )
                .unwrap();
                stdout.flush().unwrap();
                continue;
            }
            "bad-response" => {
                writeln!(stdout, "{{\"key\":0,\"ok\":true,\"result\":true}}").unwrap();
                stdout.flush().unwrap();
                continue;
            }
            "attach" => {
                std::fs::write("lease", "active").unwrap();
                if std::path::Path::new("reject").is_file() {
                    "false"
                } else {
                    "true"
                }
            }
            "detach" => {
                std::fs::remove_file("lease").unwrap();
                "true"
            }
            "discover" => {
                r#"[{"id":"private-route","title":"Today","available":true},{"id":"hist","title":"Yesterday","history":true,"available":true}]"#
            }
            "deliver" => {
                std::fs::write("delivered", &line).unwrap();
                r#""sent""#
            }
            _ => return,
        };
        writeln!(stdout, "{{\"key\":{key},\"ok\":true,\"result\":{result}}}").unwrap();
        stdout.flush().unwrap();
    }
}
