//! Connections that are slow, or do nothing at all.

use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::support::{Device, Server, computer, everyone, folder};

/// Longer than the server waits for a request.
const LONG: Duration = Duration::from_secs(20);

fn connect(server: &Server, first: &str) -> TcpStream {
    let mut stream = TcpStream::connect(server.url.strip_prefix("http://").unwrap()).unwrap();
    stream.write_all(first.as_bytes()).unwrap();
    stream
}

/// A device, and its cookie for requests written by hand.
async fn paired(server: &Server) -> (Device, String) {
    let device = server.stranger();
    let pairing = json!({"name": "phone", "join": server.join_token});
    let answer = device.post("/api/pair", pairing).await;
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    let cookie = cookie.split(';').next().unwrap().to_string();
    (device, cookie)
}

fn is_closed_within(stream: &mut TcpStream, limit: Duration) -> bool {
    let end = Instant::now() + limit;
    let mut buffer = [0; 4096];
    while let Some(left) = end
        .checked_duration_since(Instant::now())
        .filter(|l| !l.is_zero())
    {
        stream.set_read_timeout(Some(left)).unwrap();
        match stream.read(&mut buffer) {
            Ok(0) => return true,
            Ok(_) => {}
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return true,
        }
    }
    false
}

#[test]
fn connections_without_a_request_are_closed() {
    let server = Server::run(&["introduce"]);
    let request = "GET /api/info HTTP/1.1\r\nHost: localhost\r\n";
    thread::scope(|scope| {
        for (what, first) in [
            ("silent", String::new()),
            ("half a request", request.to_string()),
            ("idle after a request", format!("{request}\r\n")),
        ] {
            let mut stream = connect(&server, &first);
            scope.spawn(move || assert!(is_closed_within(&mut stream, LONG), "{what}"));
        }
        // Sending a little now and then does not help.
        let mut dripping = connect(&server, request);
        scope.spawn(move || {
            let end = Instant::now() + LONG;
            while dripping.write_all(b"A: b\r\n").is_ok() {
                assert!(Instant::now() < end, "dripping");
                sleep(Duration::from_secs(1));
            }
        });
    });
}

#[tokio::test(flavor = "multi_thread")]
async fn slow_uploads_and_downloads_are_not_cut_off() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (device, cookie) = paired(&server).await;
    let film = vec![7; 24 << 20];
    let sent = device.send(everyone(), &[("film", &film)]).await;
    let begun = device.begin(computer(), &[("letter", b"dear")]).await;
    let id = begun["transfer"]["id"].as_str().unwrap().to_string();

    let mut frame = Vec::new();
    bumblebee_core::chunk::encode(0, 0, b"dear", &mut frame);
    let head = format!(
        "POST /api/transfers/{id}/chunks HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        frame.len()
    );
    let mut upload = connect(&server, &head);
    let upload = tokio::task::spawn_blocking(move || {
        for piece in frame.chunks(2) {
            sleep(LONG / 20);
            upload.write_all(piece).unwrap();
        }
        let mut answer = String::new();
        upload.read_to_string(&mut answer).unwrap();
        answer
    });
    let download = async {
        let path = format!("/api/transfers/{sent}/files/0");
        let mut answer = device.get(&path).await;
        let mut length = 0;
        for _ in 0..4 {
            length += answer.chunk().await.unwrap().unwrap().len();
            tokio::time::sleep(LONG / 4).await;
        }
        while let Some(piece) = answer.chunk().await.unwrap() {
            length += piece.len();
        }
        length
    };
    let (upload, length) = tokio::join!(upload, download);
    let answer = upload.unwrap();
    assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");
    assert_eq!(length, film.len());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_end_of_a_paused_download_is_not_lost() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (device, cookie) = paired(&server).await;
    // Small enough to be on its way as a whole while the browser reads nothing.
    let photo = vec![7; 1 << 20];
    let sent = device.send(everyone(), &[("photo", &photo)]).await;
    let request = format!(
        "GET /api/transfers/{sent}/files/0 HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n\r\n"
    );
    let mut download = connect(&server, &request);
    let length = tokio::task::spawn_blocking(move || {
        sleep(LONG);
        // When nobody holds the connection any more, this makes the system give up at once what it
        // would otherwise give up after some minutes.
        download.write_all(b"\r\n").unwrap();
        sleep(Duration::from_millis(200));
        let mut answer = Vec::new();
        download
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let _ = download.read_to_end(&mut answer);
        let head = answer.windows(4).position(|end| end == b"\r\n\r\n");
        answer.len() - head.unwrap() - 4
    });
    assert_eq!(length.await.unwrap(), photo.len());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_part_counts_as_being_sent_only_while_more_of_it_arrives() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (device, cookie) = paired(&server).await;
    let owner = server.owner().await;
    let begun = device.begin(computer(), &[("letter", b"dear")]).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    let mut upload = connect(
        &server,
        &format!(
            "POST /api/transfers/{id}/chunks HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n\
             Content-Length: 1000\r\n\r\n"
        ),
    );
    let seen = async || {
        let state = owner.state().await;
        let devices = state["devices"].as_array().unwrap();
        let sender = devices.iter().find(|it| it["name"] == "phone").unwrap();
        (
            state["transfers"][0]["sending"].clone(),
            sender["online"].clone(),
        )
    };
    // One slow part can take minutes, and the page can't ask for anything else meanwhile.
    for _ in 0..6 {
        upload.write_all(b"slow").unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    assert_eq!(seen().await, (json!(true), json!(true)));
    // The Wi-Fi is off. Nobody closes the connection then.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(seen().await, (json!(false), json!(false)));
    drop(upload);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_removed_while_it_sends_is_told_so() {
    let dir = folder();
    let server = Server::start(dir.path());
    let owner = server.owner().await;
    let (device, cookie) = paired(&server).await;
    let begun = device.begin(computer(), &[("letter", b"dear")]).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    let mut frame = Vec::new();
    bumblebee_core::chunk::encode(0, 0, b"dear", &mut frame);
    let head = format!(
        "POST /api/transfers/{id}/chunks HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        frame.len()
    );
    let mut sending = connect(&server, &head);
    sending.write_all(&frame[..5]).unwrap();
    // Time to let the request in.
    sleep(Duration::from_millis(500));

    let state = owner.state().await;
    let mut others = state["devices"].as_array().unwrap().iter();
    let phone = others.find(|device| device["name"] == "phone").unwrap();
    let path = format!("/api/devices/{}", phone["id"].as_str().unwrap());
    assert_eq!(owner.delete(&path).await.status(), 204);
    sending.write_all(&frame[5..]).unwrap();
    let mut answer = String::new();
    sending.read_to_string(&mut answer).unwrap();
    // A 404 would only say that the transfer is gone.
    assert!(answer.starts_with("HTTP/1.1 401 "), "{answer}");
}

/// Only the list of files and their pieces are large.
#[tokio::test]
async fn small_requests_have_a_small_limit() {
    let dir = folder();
    let server = Server::start(dir.path());
    let owner = server.owner().await;
    let long = |length: usize| "a".repeat(length);
    let pairing = |name: String| json!({"name": name, "join": server.join_token});
    let too_long = [
        server
            .stranger()
            .post("/api/pair", pairing(long(16_400)))
            .await,
        owner.put("/api/me", json!({"name": long(16_400)})).await,
        owner
            .put("/api/settings", json!({"pin": long(16_400)}))
            .await,
        owner
            .post("/api/reachable", json!({"address": long(16_400)}))
            .await,
    ];
    for answer in too_long {
        assert_eq!(answer.status(), 400);
        let answer: Value = answer.json().await.unwrap();
        assert_eq!(answer["code"], "invalid");
        let sentence = "That is too much for one request. Send less at once.";
        assert_eq!(answer["message"], sentence);
    }
    let answer = server
        .stranger()
        .post("/api/pair", pairing(long(16_000)))
        .await;
    assert_eq!(answer.status(), 200);

    let names: Vec<String> = (0..500).map(|i| format!("{i}{}", long(100))).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|name| (&**name, &b"1"[..])).collect();
    let begun = owner.begin(computer(), &files).await;
    assert_eq!(begun["transfer"]["files"], 500);
}
