//! What still runs for a device ends when it is removed.

use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

use serde_json::json;

use crate::support::{Device, Server, body, computer, error, everyone, folder, refused};

/// Long enough for a busy computer, and shorter than anything else that ends a connection.
const SOON: Duration = Duration::from_secs(8);
const FILM: usize = 60_000_000;

/// A device, its id, and its cookie for requests written by hand.
async fn phone(server: &Server) -> (Device, String, String) {
    let phone = server.stranger();
    let pairing = json!({"name": "phone", "join": server.join_token});
    let answer = phone.post("/api/pair", pairing).await;
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    let cookie = cookie.split(';').next().unwrap().to_string();
    let id = body(answer).await["device"]["id"].as_str().unwrap().into();
    (phone, id, cookie)
}

fn ask(server: &Server, cookie: &str, request: &str, more: &str) -> TcpStream {
    let mut stream = TcpStream::connect(server.url.strip_prefix("http://").unwrap()).unwrap();
    // Not later, because macOS refuses it for a connection that was cut.
    stream.set_read_timeout(Some(SOON)).unwrap();
    let head = format!("{request} HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n{more}\r\n");
    stream.write_all(head.as_bytes()).unwrap();
    stream
}

/// What still comes until the connection ends, which has to be soon.
fn rest(stream: &mut TcpStream) -> usize {
    let (end, mut length, mut buffer) = (Instant::now() + SOON, 0, vec![0; 1 << 20]);
    loop {
        assert!(Instant::now() < end, "it goes on");
        match stream.read(&mut buffer) {
            Ok(0) => return length,
            Ok(read) => length += read,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                panic!("it stays open")
            }
            Err(_) => return length,
        }
    }
}

async fn remove(server: &Server, id: &str) {
    let removed = server.owner().await;
    let removed = removed.delete(&format!("/api/devices/{id}")).await;
    assert_eq!(removed.status(), 204);
}

/// Downloads of every kind that are under way: one that moves, two that are paused, and one that
/// was given to the system as a whole.
async fn downloads_end(server: &Server, remover: &Server, noticed: Duration) {
    let owner = server.owner().await;
    let film = owner.send(everyone(), &[("film", &vec![7; FILM])]).await;
    let photo = owner
        .send(everyone(), &[("photo", &vec![7; 1 << 20])])
        .await;
    let (phone, id, cookie) = phone(server).await;
    let film = format!("/api/transfers/{film}");
    let photo = format!("/api/transfers/{photo}/files/0");
    let get = |path: &str, more: &str| ask(server, &cookie, &format!("GET {path}"), more);
    let mut whole = get(&format!("{film}/files/0"), "");
    let mut part = get(&format!("{film}/files/0"), "Range: bytes=1000-\r\n");
    let mut zip = get(&format!("{film}/zip"), "");
    let mut small = get(&photo, "");
    for stream in [&mut whole, &mut part, &mut zip, &mut small] {
        stream.read_exact(&mut [0; 1000]).unwrap();
    }
    whole.read_exact(&mut vec![0; 3_000_000]).unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;

    let there = |s: &TcpStream| s.peek(&mut vec![0; 8 << 20]).unwrap();
    println!("PROBE before the removal: small {} whole {} part {}", there(&small), there(&whole), there(&part));
    remove(remover, &id).await;
    // Nothing is read meanwhile, so this is not about who is faster.
    tokio::time::sleep(noticed).await;
    for (what, stream, size) in [
        ("whole", &mut whole, FILM),
        ("part", &mut part, FILM),
        ("zip", &mut zip, FILM),
        ("small", &mut small, 1 << 20),
    ] {
        let left = tokio::task::block_in_place(|| rest(stream));
        println!("PROBE after: {what} {left}");
        assert!(left < size * 3 / 4, "{what}: {left}");
    }
    for path in [format!("{film}/files/0"), format!("{film}/zip"), photo] {
        assert_eq!(
            error(phone.get(&path).await).await,
            refused(401, "unauthorized")
        );
    }

    // It is a new device when it connects again, and nothing ends for that one.
    let pairing = json!({"name": "phone", "join": server.join_token});
    let again = body(phone.post("/api/pair", pairing).await).await;
    assert_ne!(again["device"]["id"], id);
    let answer = phone.get(&format!("{film}/files/0")).await;
    assert_eq!(answer.bytes().await.unwrap().len(), FILM);
}

#[tokio::test(flavor = "multi_thread")]
async fn downloads_of_a_removed_device_end() {
    let dir = folder();
    let server = Server::start(dir.path());
    downloads_end(&server, &server, Duration::from_millis(500)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn downloads_of_a_device_that_another_bumblebee_removed_end() {
    let (config, dir, other_dir) = (folder(), folder(), folder());
    let server = Server::start_on(config.path(), dir.path(), &[]);
    let other = Server::start_on(config.path(), other_dir.path(), &[]);
    downloads_end(&server, &other, Duration::from_secs(4)).await;
}

/// The page then says that it was disconnected. A 404 would only say that the transfer is gone.
#[tokio::test(flavor = "multi_thread")]
async fn an_upload_of_a_removed_device_ends_before_all_of_it_is_there() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (phone, id, cookie) = phone(&server).await;
    let begun = phone.begin(computer(), &[("letter", b"dear")]).await;
    let letter = begun["transfer"]["id"].as_str().unwrap();
    let requests = [
        format!("POST /api/transfers/{letter}/chunks"),
        "POST /api/transfers".to_string(),
    ];
    let length = "Content-Length: 1000\r\n";
    let mut streams = requests.map(|request| ask(&server, &cookie, &request, length));
    for stream in &mut streams {
        stream.write_all(b"the first part").unwrap();
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    remove(&server, &id).await;
    for mut stream in streams {
        let mut answer = String::new();
        stream.read_to_string(&mut answer).expect("it stays open");
        assert!(answer.starts_with("HTTP/1.1 401 "), "{answer}");
    }
}
