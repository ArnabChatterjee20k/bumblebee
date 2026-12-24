//! Asking the server whether another computer runs bumblebee.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::thread;
use std::time::{Duration, Instant};

use bumblebee_server::network;
use serde_json::{Value, json};

use crate::support::{Device, Server, body, error, folder, refused};

/// This computer as others see it. Every network that is used for this has a private one.
fn own_address() -> Ipv4Addr {
    let addresses = network::local_addresses();
    let private = addresses.into_iter().find(Ipv4Addr::is_private);
    private.expect("this computer has no address in a private network")
}

async fn ask(device: &Device, address: &str) -> reqwest::Response {
    let question = json!({"address": address});
    device.post("/api/reachable", question).await
}

async fn answers(device: &Device, port: u16) -> Value {
    let address = format!("http://{}:{port}", own_address());
    body(ask(device, &address).await).await["answers"].clone()
}

fn port(server: &Server) -> u16 {
    server.url.rsplit(':').next().unwrap().parse().unwrap()
}

/// Answers one visitor with `answer`, and gives what it was asked.
fn impostor(answer: String) -> (u16, thread::JoinHandle<String>) {
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = thread::spawn(move || {
        let (mut visitor, _) = listener.accept().unwrap();
        let mut request = [0; 1000];
        let length = visitor.read(&mut request).unwrap();
        visitor.write_all(answer.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..length]).into_owned()
    });
    (port, asked)
}

#[tokio::test]
async fn says_whether_bumblebee_runs_at_an_address() {
    let (dir, other_dir) = (folder(), folder());
    let (server, other) = (Server::start(dir.path()), Server::start(other_dir.path()));
    let introducer = Server::run(&["introduce"]);
    let phone = server.device("phone").await;
    let began = Instant::now();
    assert_eq!(answers(&phone, port(&other)).await, true);
    assert!(began.elapsed() < Duration::from_secs(3));

    let closed = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    let closed = closed.local_addr().unwrap().port();
    let location = format!("http://{}:{}/api/info", own_address(), port(&other));
    let (elsewhere, asked) = impostor(format!(
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n"
    ));
    let (endless, _asked) = impostor(format!(
        "HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n{}",
        " ".repeat(10_000)
    ));
    // It takes the same time whether something is there or not.
    for port in [closed, elsewhere, endless, port(&introducer)] {
        let began = Instant::now();
        assert_eq!(answers(&phone, port).await, false);
        let took = began.elapsed();
        assert!((3..5).contains(&took.as_secs()), "{took:?}");
    }
    let asked = asked.join().unwrap();
    assert!(asked.starts_with("GET /api/info HTTP/1.1\r\n"), "{asked}");
    assert!(!asked.to_ascii_lowercase().contains("cookie"));
}

#[tokio::test]
async fn cannot_be_used_to_look_around() {
    let dir = folder();
    let server = Server::start(dir.path());
    let address = format!("http://{}:{}", own_address(), port(&server));
    let stranger = ask(&server.stranger(), &address).await;
    assert_eq!(error(stranger).await, refused(401, "unauthorized"));

    let phone = server.device("phone").await;
    for elsewhere in [&*server.url, "http://1.1.1.1", "http://169.254.169.254"] {
        let answer = ask(&phone, elsewhere).await;
        assert_eq!(error(answer).await, refused(400, "invalid"), "{elsewhere}");
    }
    for _ in 0..10 {
        assert_eq!(body(ask(&phone, &address).await).await["answers"], true);
    }
    let answer = ask(&phone, &address).await;
    assert_eq!(error(answer).await, refused(429, "too_many_attempts"));
}
