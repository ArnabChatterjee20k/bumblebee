//! What people read in the terminal, attached to one and not.

use crate::support::{Server, folder};

#[test]
fn with_tls_it_says_that_the_browser_will_warn() {
    let dir = folder();
    let path = dir.path().to_str().unwrap();
    let shown = Server::run(&["serve", "--tls", "--dir", path])
        .output
        .join("\n");
    assert!(shown.contains("Your browser will warn"), "{shown}");
    let shown = Server::start(dir.path()).output.join("\n");
    assert!(!shown.contains("will warn"), "{shown}");
}

/// Runs it in a pseudo-terminal, types `typed`, waits until it runs, and presses Ctrl-C.
#[cfg(target_os = "linux")]
fn in_a_terminal(config: &std::path::Path, typed: &str) -> String {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};

    let program = env!("CARGO_BIN_EXE_bumblebee");
    let line = format!("timeout --foreground 20 {program} serve --port 0 --no-discovery");
    let mut child = Command::new("script")
        .args(["-qec", &line, "/dev/null"])
        .env("BUMBLEBEE_CONFIG_DIR", config)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut keyboard = child.stdin.take().unwrap();
    keyboard.write_all(typed.as_bytes()).unwrap();
    let mut screen = child.stdout.take().unwrap();
    let mut shown = Vec::new();
    let mut byte = [0];
    let mut stopped = false;
    while screen.read(&mut byte).unwrap() == 1 {
        shown.push(byte[0]);
        if byte[0] != b'\n' || stopped {
            continue;
        }
        let text = String::from_utf8_lossy(&shown);
        if text.contains("Files are saved in:") {
            stopped = true;
            keyboard.write_all(b"\x03").unwrap();
        }
    }
    child.wait().unwrap();
    String::from_utf8(shown).unwrap()
}

#[cfg(target_os = "linux")]
#[test]
fn in_a_terminal_serve_asks_once_where_to_save() {
    let (dir, config) = (folder(), folder());
    let chosen = dir.path().join("from phone");
    let typed = format!("{}\n", chosen.display());
    let first = in_a_terminal(config.path(), &typed);
    assert!(
        first.contains("Where should received files be saved?"),
        "{first}"
    );
    assert!(chosen.join(".bumblebee").is_dir());
    let second = in_a_terminal(config.path(), "");
    assert!(!second.contains("Where should"), "{second}");
    let saved = format!("saved in: {}  (change with --dir)", chosen.display());
    assert!(second.contains(&saved), "{second}");
    assert!(
        second.contains("Scan this with your phone's camera"),
        "{second}"
    );
}

#[test]
fn introduce_shows_addresses_that_can_be_opened() {
    let shown = Server::run(&["introduce"]).output.join("\n");
    assert!(!shown.contains("0.0.0.0"), "{shown}");
    assert!(shown.contains("http://127.0.0.1:"), "{shown}");
    for address in bumblebee_server::network::local_addresses() {
        assert!(shown.contains(&format!("http://{address}:")), "{shown}");
    }
    assert!(shown.contains("public address with https"), "{shown}");
    let shown = Server::run(&["introduce", "--bind", "127.0.0.1"])
        .output
        .join("\n");
    assert!(!shown.contains("On another device"), "{shown}");
}
