//! `bumblebee send` while bumblebee is already running for the same folder.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::support::{Device, Server, command, folder};

fn send(what: &Path, dir: &Path) -> Server {
    let (what, dir) = (what.to_str().unwrap(), dir.to_str().unwrap());
    Server::run(&["send", what, "--dir", dir])
}

/// Where a server for `dir` says how it can be reached.
fn contact(dir: &Path) -> std::path::PathBuf {
    // Each save folder of a test has its own settings.
    contact_in(&dir.join(".bumblebee/config"), dir)
}

fn contact_in(settings: &Path, dir: &Path) -> std::path::PathBuf {
    let name = format!("{:?}", fs::canonicalize(dir).unwrap());
    settings
        .join("running")
        .join(bumblebee_core::secret::hash(&name))
}

/// A folder with a file `letter`.
fn letter() -> (tempfile::TempDir, std::path::PathBuf) {
    let source = folder();
    let letter = source.path().join("letter");
    fs::write(&letter, "dear").unwrap();
    (source, letter)
}

async fn wait_for_offers(device: &Device, labels: &[&str]) -> Vec<Value> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let transfers = device.state().await["transfers"]
            .as_array()
            .unwrap()
            .clone();
        if transfers.iter().map(|t| &t["label"]).eq(labels) {
            return transfers;
        }
        assert!(Instant::now() < end, "{transfers:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn a_running_server_offers_the_files_until_send_stops() {
    let dir = folder();
    let (_source, letter) = letter();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;

    let mut sending = send(&letter, dir.path());
    assert_eq!(sending.url, server.url);
    assert_eq!(sending.join_token, server.join_token);
    assert_eq!(sending.pin, server.pin);
    let shown = sending.output.join("\n");
    assert!(shown.contains("already running"), "{shown}");
    assert!(shown.contains("letter (1 file)"), "{shown}");
    assert!(shown.contains("--port and --no-discovery"), "{shown}");
    let offers = wait_for_offers(&phone, &["letter"]).await;
    assert_eq!(offers[0]["sender"], Value::Null);
    let id = offers[0]["id"].as_str().unwrap();
    let file = phone.get(&format!("/api/transfers/{id}/files/0")).await;
    assert_eq!(file.text().await.unwrap(), "dear");
    #[cfg(unix)]
    assert!(sending.interrupt().success());
    #[cfg(not(unix))]
    sending.kill();
    wait_for_offers(&phone, &[]).await;

    let mut sending = send(&letter, dir.path());
    wait_for_offers(&phone, &["letter"]).await;
    sending.kill();
    wait_for_offers(&phone, &[]).await;
}

#[tokio::test]
async fn servers_for_different_folders_run_side_by_side() {
    let (dir, other_dir) = (folder(), folder());
    let (_source, letter) = letter();
    let server = Server::start(dir.path());
    let sending = send(&letter, other_dir.path());
    assert_ne!(sending.url, server.url);
    wait_for_offers(&sending.device("phone").await, &["letter"]).await;
    wait_for_offers(&server.device("phone").await, &[]).await;
}

#[tokio::test]
async fn a_server_that_was_killed_is_not_mistaken_for_a_running_one() {
    let dir = folder();
    let (_source, letter) = letter();
    let mut server = Server::start(dir.path());
    server.kill();
    assert!(contact(dir.path()).exists());
    let sending = send(&letter, dir.path());
    let shown = sending.output.join("\n");
    assert!(!shown.contains("already running"), "{shown}");
    wait_for_offers(&sending.device("phone").await, &["letter"]).await;
}

#[test]
fn problems_with_handing_over_are_explained() {
    let dir = folder();
    let (_source, letter) = letter();
    let _server = Server::start(dir.path());
    let fails = |arguments: &[&str]| {
        let folder = ["--dir", dir.path().to_str().unwrap()];
        let output = command(&[arguments, &folder].concat()).output().unwrap();
        assert!(!output.status.success());
        String::from_utf8(output.stderr).unwrap()
    };
    // Windows adds a drive and turns the slashes around.
    let missing = Path::new("no").join("such").join("file");
    let problem = fails(&["send", missing.to_str().unwrap()]);
    let expected = format!("There is no file or folder called {}", missing.display());
    assert!(problem.contains(&expected), "{problem}");
    assert!(!problem.contains("os error"), "{problem}");
    assert!(fails(&["send", letter.to_str().unwrap(), "--tls"]).contains("without --tls"));
}

#[tokio::test]
async fn only_who_knows_the_secret_may_hand_over_files() {
    let (dir, settings) = (folder(), folder());
    let (_source, letter) = letter();
    let server = Server::start_on(settings.path(), dir.path(), &[]);
    let phone = server.device("phone").await;
    let control = contact_in(settings.path(), dir.path());
    // Others can often read what is in the save folder.
    assert!(!control.starts_with(dir.path()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&control), 0o600);
        assert_eq!(mode(control.parent().unwrap()), 0o700);
    }
    let known: Value = serde_json::from_str(&fs::read_to_string(&control).unwrap()).unwrap();
    let address = known["address"].as_str().unwrap();
    assert!(address.starts_with("127.0.0.1:"), "{address}");
    let ask = |secret: &str| {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let paths = serde_json::json!({"paths": [letter], "tls": false});
        let _ = stream.write_all(format!("{secret}\n{paths}\n").as_bytes());
        let mut answer = vec![0; 1000];
        let length = stream.read(&mut answer).unwrap_or(0);
        (length > 0, stream)
    };
    for wrong in ["", "guess", &"0".repeat(64), "GET / HTTP/1.1"] {
        assert!(!ask(wrong).0, "{wrong:?}");
    }
    wait_for_offers(&phone, &[]).await;
    let (answered, connection) = ask(known["secret"].as_str().unwrap());
    assert!(answered);
    wait_for_offers(&phone, &["letter"]).await;
    drop(connection);
    wait_for_offers(&phone, &[]).await;
}

#[cfg(unix)]
#[test]
fn send_ends_when_the_running_server_stops() {
    let dir = folder();
    let (_source, letter) = letter();
    let mut server = Server::start(dir.path());
    let mut sending = send(&letter, dir.path());
    assert!(server.interrupt().success());
    assert!(!contact(dir.path()).exists());
    assert!(!sending.wait().success());
}

#[test]
fn send_does_not_wait_for_another_program() {
    let dir = folder();
    let (_source, letter) = letter();
    let _server = Server::start(dir.path());
    // As if left behind, and the port was given to a program that never says anything.
    let silent = TcpListener::bind("127.0.0.1:0").unwrap();
    let left = serde_json::json!({"address": silent.local_addr().unwrap(), "secret": "old"});
    fs::write(contact(dir.path()), left.to_string()).unwrap();
    let arguments = [
        "send",
        letter.to_str().unwrap(),
        "--dir",
        dir.path().to_str().unwrap(),
    ];
    let mut sending = command(&arguments).spawn().unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    while sending.try_wait().unwrap().is_none() {
        if Instant::now() > end {
            sending.kill().unwrap();
            panic!("still waiting");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let output = sending.wait_with_output().unwrap();
    let problem = String::from_utf8(output.stderr).unwrap();
    assert!(problem.contains("already running"), "{problem}");
}
