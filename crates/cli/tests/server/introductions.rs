use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{Error, Message, client::IntoClientRequest};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use crate::support::{Server, body, error, folder, refused};

const ROOM: &str = "0123456789abcdef";
const OTHER_ROOM: &str = "fedcba9876543210";

struct Peer {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: String,
}

async fn open(server: &Server, headers: &[(&'static str, &str)]) -> Result<Peer, Error> {
    let url = format!("{}/api/introduce", server.url.replace("http", "ws"));
    let mut request = url.into_client_request().unwrap();
    for (name, value) in headers {
        request.headers_mut().insert(*name, value.parse().unwrap());
    }
    let (socket, _) = connect_async(request).await?;
    let mut peer = Peer {
        socket,
        id: String::new(),
    };
    let welcome = peer.next().await;
    assert_eq!(welcome["type"], "welcome");
    peer.id = welcome["id"].as_str().unwrap().to_string();
    Ok(peer)
}

/// A visitor of a public introducer; every address is its own network.
async fn visitor(server: &Server, address: &str, name: &str, rooms: &[&str]) -> Peer {
    let mut peer = open(server, &[("x-forwarded-for", address)]).await.unwrap();
    peer.hello(name, rooms).await;
    peer
}

impl Peer {
    async fn say(&mut self, message: Value) {
        self.socket
            .send(Message::text(message.to_string()))
            .await
            .unwrap();
    }

    async fn hello(&mut self, name: &str, rooms: &[&str]) {
        self.say(json!({"type": "hello", "name": name, "rooms": rooms}))
            .await;
    }

    async fn next(&mut self) -> Value {
        let text = async {
            loop {
                if let Message::Text(text) = self.socket.next().await.unwrap().unwrap() {
                    return serde_json::from_str(&text).unwrap();
                }
            }
        };
        let answer = tokio::time::timeout(Duration::from_secs(20), text).await;
        answer.expect("no answer")
    }

    /// Waits until the list of peers has these names.
    async fn peers(&mut self, names: &[&str]) -> Vec<Value> {
        loop {
            let message = self.next().await;
            let Some(peers) = message["peers"].as_array() else {
                continue;
            };
            if peers
                .iter()
                .map(|p| p["name"].as_str().unwrap())
                .eq(names.iter().copied())
            {
                return peers.clone();
            }
        }
    }

    async fn expect(&mut self, kind: &str) -> Value {
        loop {
            let message = self.next().await;
            if message["type"] == kind {
                return message;
            }
        }
    }
}

fn introducer() -> Server {
    Server::run(&["introduce", "--trust-proxy"])
}

#[tokio::test]
async fn an_introducer_has_no_file_storage() {
    let server = introducer();
    let visitor = server.stranger();
    let info = body(visitor.get("/api/info").await).await;
    assert_eq!(
        (&info["mode"], &info["pinRequired"]),
        (&"introducer".into(), &false.into())
    );
    assert_eq!(
        error(visitor.get("/api/state").await).await,
        refused(404, "not_found")
    );
}

#[tokio::test]
async fn devices_in_a_room_find_each_other_and_exchange_signals() {
    let server = introducer();
    let mut a = visitor(&server, "198.51.100.1", "a", &[ROOM, OTHER_ROOM]).await;
    let mut b = visitor(&server, "198.51.100.2", "b", &[ROOM, "only b knows this"]).await;
    let seen = a.peers(&["b"]).await;
    assert_eq!(
        seen[0],
        json!({"id": b.id, "name": "b", "device": null, "rooms": [ROOM], "nearby": false, "address": null})
    );
    b.peers(&["a"]).await;
    a.say(json!({"type": "signal", "to": b.id, "data": {"sdp": "x"}}))
        .await;
    let signal = b.expect("signal").await;
    assert_eq!(
        signal,
        json!({"type": "signal", "from": a.id, "data": {"sdp": "x"}})
    );

    b.hello("b", &[]).await;
    a.peers(&[]).await;
    b.hello("b", &[ROOM]).await;
    a.peers(&["b"]).await;
    drop(b);
    a.peers(&[]).await;
}

#[tokio::test]
async fn rooms_are_kept_apart() {
    let server = introducer();
    let mut a = visitor(&server, "198.51.100.1", "a", &[ROOM]).await;
    let mut c = visitor(&server, "198.51.100.3", "c", &[OTHER_ROOM]).await;
    c.peers(&[]).await;
    a.peers(&[]).await;
    c.say(json!({"type": "signal", "to": a.id, "data": 1}))
        .await;
    // Something `a` does hear afterwards shows that the signal was dropped, not late.
    let _b = visitor(&server, "198.51.100.2", "b", &[ROOM]).await;
    let next = a.next().await;
    assert_eq!(next["peers"][0]["name"], "b");
}

#[tokio::test]
async fn devices_behind_the_same_public_address_are_nearby() {
    let server = introducer();
    let mut a = visitor(&server, "2001:db8:1:1::1", "a", &[]).await;
    let mut b = visitor(&server, "2001:db8:1:1:ffff::2", "b", &[]).await;
    let mut c = visitor(&server, "2001:db8:1:2::1", "c", &[]).await;
    let seen = a.peers(&["b"]).await;
    assert_eq!(
        (&seen[0]["nearby"], &seen[0]["address"]),
        (&true.into(), &Value::Null)
    );
    b.peers(&["a"]).await;
    c.peers(&[]).await;
}

#[tokio::test]
async fn a_port_after_the_forwarded_address_is_ignored() {
    let server = introducer();
    let mut a = visitor(&server, "203.0.113.7:5123", "a", &[]).await;
    let _b = visitor(&server, "203.0.113.7", "b", &[]).await;
    assert_eq!(a.peers(&["b"]).await[0]["nearby"], true);
    let mut c = visitor(&server, "[2001:db8::1]:443", "c", &[]).await;
    let _d = visitor(&server, "[2001:db8::2]", "d", &[]).await;
    assert_eq!(c.peers(&["d"]).await[0]["nearby"], true);
}

#[tokio::test]
async fn devices_with_an_unknown_address_are_nearby_to_nobody() {
    let server = introducer();
    let mut a = visitor(&server, "unknown", "a", &[ROOM]).await;
    let mut b = open(&server, &[]).await.unwrap();
    b.hello("b", &[OTHER_ROOM]).await;
    b.peers(&[]).await;
    let mut same_as_proxy = visitor(&server, "127.0.0.1", "c", &[]).await;
    same_as_proxy.peers(&[]).await;

    a.say(json!({"type": "createCode"})).await;
    let made = a.expect("code").await;
    b.say(json!({"type": "useCode", "code": made["code"]}))
        .await;
    b.expect("codeAccepted").await;
    b.hello("b", &[ROOM]).await;
    assert_eq!(a.peers(&["b"]).await[0]["nearby"], false);

    let mut more = Vec::new();
    for _ in 0..70 {
        more.push(open(&server, &[]).await.expect("too many for one address"));
    }
}

#[tokio::test]
async fn a_device_that_does_not_read_gets_only_the_latest_list() {
    let server = introducer();
    let rooms: Vec<String> = (0..32).map(|i| format!("{i:0>128}")).collect();
    let rooms: Vec<&str> = rooms.iter().map(String::as_str).collect();
    let mut readers = Vec::new();
    for i in 0..16 {
        let address = format!("198.51.100.{i}");
        readers.push(visitor(&server, &address, &format!("slow {i:02}"), &rooms).await);
    }
    let mut busy = visitor(&server, "203.0.113.1", "busy", &rooms).await;
    for i in 0..190 {
        busy.hello(&format!("name {i:03}"), &rooms).await;
    }
    busy.say(json!({"type": "createCode"})).await;
    busy.expect("code").await;
    #[cfg(target_os = "linux")]
    {
        let used = server.peak_memory();
        assert!(used < 60 << 20, "{} MB were used", used >> 20);
    }
    let mut lists = 0;
    let slow = &mut readers[0];
    loop {
        let message = slow.next().await;
        lists += 1;
        if message["peers"][0]["name"] == "name 189" {
            break;
        }
    }
    assert!(lists < 190, "{lists} lists were waiting");
}

#[tokio::test]
async fn a_device_that_does_not_read_its_signals_is_dropped() {
    let server = introducer();
    let mut slow = visitor(&server, "198.51.100.1", "slow", &[ROOM]).await;
    let mut busy = visitor(&server, "198.51.100.2", "busy", &[ROOM]).await;
    busy.peers(&["slow"]).await;
    let signal = json!({"type": "signal", "to": slow.id, "data": "x".repeat(60_000)});
    for _ in 0..190 {
        busy.say(signal.clone()).await;
    }
    busy.peers(&[]).await;
    #[cfg(target_os = "linux")]
    {
        let used = server.peak_memory();
        assert!(used < 40 << 20, "{} MB were used", used >> 20);
    }
    let end = async { while let Some(Ok(_)) = slow.socket.next().await {} };
    let end = tokio::time::timeout(Duration::from_secs(20), end).await;
    end.expect("it is still connected");
}

#[tokio::test]
async fn a_code_works_once() {
    let server = introducer();
    let mut a = visitor(&server, "198.51.100.1", "a", &[]).await;
    a.say(json!({"type": "createCode"})).await;
    let made = a.expect("code").await;
    assert_eq!(made["code"].as_str().unwrap().len(), 6);
    let mut b = visitor(&server, "198.51.100.2", "b", &[]).await;
    let attempt = json!({"type": "useCode", "code": made["code"]});
    b.say(attempt.clone()).await;
    assert_eq!(b.expect("codeAccepted").await["room"], made["room"]);
    b.say(attempt.clone()).await;
    assert_eq!(b.expect("error").await["code"], "wrong_code");
    for _ in 0..4 {
        b.say(attempt.clone()).await;
        assert_eq!(b.expect("error").await["code"], "wrong_code");
    }
    b.say(attempt).await;
    assert_eq!(b.expect("error").await["code"], "too_many_attempts");
}

#[tokio::test]
async fn nonsense_is_refused_and_oversized_messages_end_the_connection() {
    let server = introducer();
    let mut a = visitor(&server, "198.51.100.1", "a", &[]).await;
    a.peers(&[]).await;
    a.say(json!({"type": "dance"})).await;
    assert_eq!(a.expect("error").await["code"], "invalid");
    for room in ["too short", &"é".repeat(65), &"\u{1}".repeat(20)] {
        a.hello("a", &[room]).await;
        assert_eq!(a.expect("error").await["code"], "invalid");
    }
    let _ = a.socket.send(Message::text("x".repeat(65 * 1024))).await;
    let end = tokio::time::timeout(Duration::from_secs(5), a.socket.next())
        .await
        .unwrap();
    assert!(!matches!(end, Some(Ok(Message::Text(_)))));
}

#[tokio::test]
async fn one_address_cannot_open_endless_connections() {
    let server = introducer();
    let mut open_ones = Vec::new();
    for _ in 0..64 {
        open_ones.push(
            open(&server, &[("x-forwarded-for", "1.1.1.1, 198.51.100.1")])
                .await
                .unwrap(),
        );
    }
    let Err(Error::Http(refusal)) = open(&server, &[("x-forwarded-for", "198.51.100.1")]).await
    else {
        panic!("connection 65 was accepted");
    };
    assert_eq!(refusal.status(), 429);
    open(&server, &[("x-forwarded-for", "198.51.100.2")])
        .await
        .unwrap();
}

/// A connected device: its cookie and its id.
async fn paired(server: &Server, name: &str) -> (String, String) {
    let pair = json!({"name": name, "join": server.join_token});
    let answer = server.stranger().post("/api/pair", pair).await;
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    let cookie = cookie.split(';').next().unwrap().to_string();
    let device = body(answer).await["device"]["id"].clone();
    (cookie, device.as_str().unwrap().to_string())
}

#[tokio::test]
async fn many_tabs_of_one_device_leave_room_for_others() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (many, _) = paired(&server, "many").await;
    let (other, _) = paired(&server, "other").await;
    let mut tabs = Vec::new();
    let refusal = loop {
        match open(&server, &[("cookie", &many)]).await {
            Ok(tab) => tabs.push(tab),
            Err(Error::Http(refusal)) => break refusal,
            Err(error) => panic!("{error}"),
        }
    };
    assert_eq!((refusal.status().as_u16(), tabs.len()), (429, 16));
    open(&server, &[("cookie", &other)]).await.unwrap();

    // A closed tab makes room for the next one.
    tabs.pop().unwrap().socket.close(None).await.unwrap();
    let again = async {
        while open(&server, &[("cookie", &many)]).await.is_err() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), again)
        .await
        .expect("no room for another tab");
}

#[tokio::test]
async fn at_home_a_session_is_needed_and_everyone_is_nearby() {
    let dir = folder();
    let server = Server::start(dir.path());
    let Err(Error::Http(refusal)) = open(&server, &[]).await else {
        panic!("a stranger was let in");
    };
    assert_eq!(refusal.status(), 401);

    let mut cookies = Vec::new();
    let mut ids = Vec::new();
    for name in ["a", "b"] {
        let (cookie, id) = paired(&server, name).await;
        cookies.push(cookie);
        ids.push(id);
    }
    let foreign = [
        ("cookie", cookies[0].as_str()),
        ("origin", "http://evil.example"),
    ];
    let Err(Error::Http(refusal)) = open(&server, &foreign).await else {
        panic!("another site was let in");
    };
    assert_eq!(refusal.status(), 403);

    let mut a = open(&server, &[("cookie", &cookies[0])]).await.unwrap();
    let mut b = open(&server, &[("cookie", &cookies[1])]).await.unwrap();
    a.hello("a", &[]).await;
    b.hello("b", &[]).await;
    let seen = a.peers(&["b"]).await;
    // Loopback is of no use to another device.
    assert_eq!(
        (&seen[0]["nearby"], &seen[0]["address"]),
        (&true.into(), &Value::Null)
    );

    // Another tab of the same browser. The one that showed itself last comes first.
    let mut tab = open(&server, &[("cookie", &cookies[1])]).await.unwrap();
    tab.hello("b", &[]).await;
    let both = a.peers(&["b", "b"]).await;
    assert!(both.iter().all(|peer| peer["device"] == ids[1].as_str()));
    assert_eq!(both[1]["id"], seen[0]["id"]);
    b.hello("b", &[]).await;
    assert_eq!(a.peers(&["b", "b"]).await[0]["id"], seen[0]["id"]);

    server
        .owner()
        .await
        .delete(&format!("/api/devices/{}", ids[1]))
        .await;
    a.peers(&[]).await;
}
