use std::fs;
use std::net::TcpListener;

use serde_json::Value;

use crate::support::{Server, body, command, error, folder, refused};

#[tokio::test]
async fn send_offers_files_to_every_device_without_copying_them() {
    let (dir, source) = (folder(), folder());
    let trip = source.path().join("trip");
    fs::create_dir(&trip).unwrap();
    fs::write(trip.join("a.txt"), "hello").unwrap();
    let paths = [trip.to_str().unwrap(), dir.path().to_str().unwrap()];
    let server = Server::run(&["send", paths[0], "--dir", paths[1]]);
    assert!(
        server
            .output
            .iter()
            .any(|line| line.contains("trip (1 file)"))
    );

    let phone = server.device("phone").await;
    let transfer = &phone.state().await["transfers"][0];
    assert_eq!(
        (&transfer["sender"], &transfer["complete"]),
        (&Value::Null, &true.into())
    );
    let id = transfer["id"].as_str().unwrap();
    let file = phone.get(&format!("/api/transfers/{id}/files/0")).await;
    assert_eq!(file.text().await.unwrap(), "hello");
    let remove = phone.delete(&format!("/api/transfers/{id}")).await;
    assert_eq!(error(remove).await, refused(403, "forbidden"));

    let owner = server.owner().await;
    assert_eq!(
        owner.delete(&format!("/api/transfers/{id}")).await.status(),
        204
    );
    assert!(trip.join("a.txt").exists());
}

#[test]
fn problems_at_the_start_are_explained() {
    let dir = folder();
    let path = dir.path().to_str().unwrap();
    let fails = |arguments: &[&str]| {
        let output = command(arguments).output().unwrap();
        assert!(!output.status.success());
        String::from_utf8(output.stderr).unwrap()
    };
    let taken = TcpListener::bind("0.0.0.0:0").unwrap();
    let port = taken.local_addr().unwrap().port().to_string();
    assert!(
        fails(&["serve", "--dir", path, "--port", &port])
            .contains(&format!("port {port} is in use"))
    );
    assert!(fails(&["send", "/no/such/file", "--dir", path]).contains("/no/such/file"));
    assert!(fails(&["serve", "--dir", path, "--pin", "1"]).contains("4 to 12"));
    let _running = Server::start(dir.path());
    assert!(fails(&["serve", "--dir", path]).contains("already running"));
}

#[tokio::test]
async fn the_web_app_is_served_with_strict_headers() {
    let dir = folder();
    let server = Server::start(dir.path());
    let visitor = server.stranger();
    for path in ["/", "/some/page"] {
        let page = visitor.get(path).await;
        assert_eq!(page.status(), 200);
        let headers = page.headers();
        assert_eq!(headers["content-type"], "text/html");
        assert_eq!(headers["cache-control"], "no-cache");
        assert_eq!(headers["x-content-type-options"], "nosniff");
        assert_eq!(headers["referrer-policy"], "no-referrer");
        let policy = headers["content-security-policy"].to_str().unwrap();
        assert!(policy.starts_with("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'"));
        assert!(page.text().await.unwrap().contains("bumblebee"));
    }
    let info = visitor.get("/api/info").await;
    assert_eq!(info.headers()["cache-control"], "no-store");
    let info = body(info).await;
    assert_eq!(
        (&info["mode"], &info["pinRequired"]),
        (&"server".into(), &true.into())
    );
}

#[cfg(unix)]
#[tokio::test]
async fn it_stops_promptly_even_with_connections_open() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::File::create(&film).unwrap().set_len(1 << 30).unwrap();
    let mut server = Server::run(&[
        "send",
        film.to_str().unwrap(),
        "--dir",
        dir.path().to_str().unwrap(),
    ]);
    let phone = server.device("phone").await;
    let id = phone.state().await["transfers"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let _unread = phone.get(&format!("/api/transfers/{id}/files/0")).await;
    let started = std::time::Instant::now();
    assert!(server.interrupt().success());
    assert!(started.elapsed().as_secs() < 5);
}

#[test]
fn without_a_terminal_the_remembered_folder_is_used_but_never_recreated() {
    let (dir, config) = (folder(), folder());
    let gone = dir.path().join("usb");
    fs::write(config.path().join("save-folder"), gone.to_str().unwrap()).unwrap();
    let output = command(&["serve", "--port", "0"])
        .env("BUMBLEBEE_CONFIG_DIR", config.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("is not there")
    );
    assert!(!gone.exists());
}
<<<<<<< HEAD

/// Runs it in a pseudo-terminal, types `typed`, waits until it runs, and presses Ctrl-C.
#[cfg(target_os = "linux")]
fn in_a_terminal(config: &std::path::Path, typed: &str) -> String {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};

    let program = env!("CARGO_BIN_EXE_bumblebee");
    let line = format!("{program} serve --port 0 --no-discovery --no-qr");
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
    while screen.read(&mut byte).unwrap() == 1 {
        shown.push(byte[0]);
        if shown.ends_with(b"Ctrl-C to stop.") {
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
    let first = in_a_terminal(config.path(), &format!("{}\n", chosen.display()));
    assert!(
        first.contains("Where should received files be saved?"),
        "{first}"
    );
    assert!(chosen.join(".bumblebee").is_dir());
    let second = in_a_terminal(config.path(), "");
    assert!(!second.contains("Where should"), "{second}");
    let saved = format!("saved in: {}  (change with --dir)", chosen.display());
    assert!(second.contains(&saved), "{second}");
}

#[test]
fn it_calls_itself_by_the_name_people_type() {
    let output = command(&["--version"]).output().unwrap();
    let expected = format!("bumblebee {}\n", env!("CARGO_PKG_VERSION"));
    assert_eq!(String::from_utf8(output.stdout).unwrap(), expected);
}
=======
>>>>>>> origin/batch-3
