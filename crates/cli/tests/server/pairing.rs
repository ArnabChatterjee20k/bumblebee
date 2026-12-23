use reqwest::Method;
use serde_json::{Value, json};

use crate::support::{Server, body, error, folder, refused};

#[tokio::test]
async fn a_device_can_join_with_the_pin_the_qr_code_or_the_owner_link() {
    let dir = folder();
    let server = Server::start(dir.path());
    let pin = server.pin.clone().unwrap();
    for (key, secret, owner) in [
        ("pin", &pin, false),
        ("join", &server.join_token, false),
        ("owner", &server.owner_token, true),
    ] {
        let device = server.stranger();
        let answer = device
            .post("/api/pair", json!({"name": "phone", key: secret}))
            .await;
        let cookie = answer.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(cookie.starts_with("bumblebee_session_"));
        assert!(cookie.ends_with("; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000"));
        assert_eq!(body(answer).await["device"]["owner"], owner);
        let me = &device.state().await["me"];
        assert_eq!((&me["owner"], &me["online"]), (&json!(owner), &json!(true)));
    }
}

#[tokio::test]
async fn without_a_pin_anyone_can_join() {
    let dir = folder();
    let server = Server::run(&["serve", "--no-pin", "--dir", dir.path().to_str().unwrap()]);
    let device = server.stranger();
    assert_eq!(
        body(device.get("/api/info").await).await["pinRequired"],
        false
    );
    body(device.post("/api/pair", json!({"name": "phone"})).await).await;
    device.state().await;
}

#[tokio::test]
async fn the_pin_stays_the_same_after_a_restart() {
    let dir = folder();
    let first = Server::start(dir.path());
    let device = first.device("phone").await;
    let session = device.state().await["me"]["id"].clone();
    let pin = first.pin.clone();
    drop(first);
    assert!(pin.as_ref().is_some_and(|pin| pin.len() == 6));
    let second = Server::start(dir.path());
    assert_eq!(second.pin, pin);
    let devices = second.owner().await.state().await["devices"].clone();
    assert!(
        devices
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"] == session)
    );
}

#[tokio::test]
async fn guessing_the_pin_is_stopped_but_the_qr_code_still_works() {
    let dir = folder();
    let server = Server::run(&[
        "serve",
        "--pin",
        "right",
        "--dir",
        dir.path().to_str().unwrap(),
    ]);
    let device = server.stranger();
    let nothing = device.post("/api/pair", json!({"name": "phone"})).await;
    assert_eq!(error(nothing).await, refused(403, "wrong_pin"));
    for _ in 0..5 {
        let answer = device
            .post("/api/pair", json!({"name": "phone", "pin": "wrong"}))
            .await;
        assert_eq!(error(answer).await, refused(403, "wrong_pin"));
    }
    let answer = device
        .post("/api/pair", json!({"name": "phone", "pin": "right"}))
        .await;
    let wait: u64 = answer.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=60).contains(&wait));
    assert_eq!(error(answer).await, refused(429, "too_many_attempts"));
    server.device("other phone").await;
}

#[tokio::test]
async fn pairing_again_keeps_the_device_and_the_owner_link_upgrades_it() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let again = body(device.post("/api/pair", json!({"name": "phone"})).await).await;
    assert_eq!(again["device"]["id"], device.id.as_str());
    assert_eq!(again["device"]["owner"], false);
    let upgrade = json!({"name": "phone", "owner": server.owner_token});
    let upgraded = body(device.post("/api/pair", upgrade).await).await;
    assert_eq!(upgraded["device"]["id"], device.id.as_str());
    assert_eq!(upgraded["device"]["owner"], true);
    body(device.get("/api/settings").await).await;
}

#[tokio::test]
async fn devices_can_rename_themselves() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let renamed = body(device.put("/api/me", json!({"name": " red\n phone"})).await).await;
    assert_eq!(renamed["name"], "red phone");
    assert_eq!(renamed["online"], true);
    assert_eq!(device.state().await["me"]["name"], "red phone");
}

#[tokio::test]
async fn nothing_works_without_a_session() {
    let dir = folder();
    let server = Server::start(dir.path());
    let stranger = server.stranger();
    for (method, path) in [
        (Method::GET, "/api/state"),
        (Method::PUT, "/api/me"),
        (Method::POST, "/api/transfers"),
        (Method::GET, "/api/transfers/a"),
        (Method::DELETE, "/api/transfers/a"),
        (Method::POST, "/api/transfers/a/chunks"),
        (Method::GET, "/api/transfers/a/files"),
        (Method::GET, "/api/transfers/a/files/0"),
        (Method::GET, "/api/transfers/a/zip"),
        (Method::GET, "/api/settings"),
        (Method::PUT, "/api/settings"),
        (Method::DELETE, "/api/devices/a"),
    ] {
        let made_up = stranger
            .request(method.clone(), path)
            .header("cookie", "bumblebee_session_0123456789abcdef=made-up");
        let answer = made_up.send().await.unwrap();
        assert_eq!(
            error(answer).await,
            refused(401, "unauthorized"),
            "{method} {path}"
        );
    }
}

#[tokio::test]
async fn other_web_sites_are_refused() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let rename = |header: &str, value: &str| {
        device
            .request(Method::PUT, "/api/me")
            .header(header, value)
            .json(&json!({"name": "x"}))
            .send()
    };
    let foreign = rename("origin", "http://evil.example").await.unwrap();
    assert_eq!(error(foreign).await, refused(403, "forbidden"));
    let hidden = rename("origin", "null").await.unwrap();
    assert_eq!(error(hidden).await, refused(403, "forbidden"));
    let own = rename("origin", &server.url).await.unwrap();
    assert!(own.status().is_success());
    for host in ["evil.example", "bumblebee.local.evil.example"] {
        let answer = device
            .request(Method::GET, "/api/info")
            .header("host", host);
        assert_eq!(
            error(answer.send().await.unwrap()).await,
            refused(403, "forbidden")
        );
    }
    for host in ["bumblebee.local:7878", "localhost", "[::1]:80"] {
        let answer = device
            .request(Method::GET, "/api/info")
            .header("host", host);
        assert!(answer.send().await.unwrap().status().is_success(), "{host}");
    }
}

#[tokio::test]
async fn only_the_owner_sees_and_changes_settings() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    for answer in [
        device.get("/api/settings").await,
        device.put("/api/settings", json!({"pin": null})).await,
        device.delete(&format!("/api/devices/{}", device.id)).await,
    ] {
        assert_eq!(error(answer).await, refused(403, "forbidden"));
    }

    let owner = server.owner().await;
    let before = body(owner.get("/api/settings").await).await;
    assert_eq!(before["pin"].as_str(), server.pin.as_deref());
    assert_eq!(before["saveDir"].as_str(), dir.path().to_str());
    assert!(before["qr"].as_str().unwrap().starts_with("<svg"));
    let link = before["urls"][0].as_str().unwrap();
    assert!(link.ends_with(&format!("/#join={}", server.join_token)));

    for bad in [
        json!({}),
        json!({"pin": "abc"}),
        json!({"pin": "1234567890123"}),
        json!([]),
    ] {
        assert_eq!(
            error(owner.put("/api/settings", bad).await).await,
            refused(400, "invalid")
        );
    }
    let after = body(owner.put("/api/settings", json!({"pin": "honey"})).await).await;
    assert_eq!(after["pin"], "honey");
    assert_ne!(
        after["urls"], before["urls"],
        "the old QR code must stop working"
    );
    let old = json!({"name": "late", "join": server.join_token});
    assert_eq!(
        error(server.stranger().post("/api/pair", old).await).await,
        refused(403, "wrong_pin")
    );
    let new = json!({"name": "new", "pin": "honey"});
    body(server.stranger().post("/api/pair", new).await).await;
    device.state().await;

    let off = body(owner.put("/api/settings", json!({"pin": null})).await).await;
    assert_eq!(off["pin"], Value::Null);
    drop(server);
    assert_eq!(Server::start(dir.path()).pin, None, "off is remembered");
}

#[tokio::test]
async fn a_removed_device_is_out() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let owner = server.owner().await;
    let path = format!("/api/devices/{}", device.id);
    assert_eq!(owner.delete(&path).await.status(), 204);
    assert_eq!(
        error(device.get("/api/state").await).await,
        refused(401, "unauthorized")
    );
    assert_eq!(
        error(owner.delete(&path).await).await,
        refused(404, "not_found")
    );
}

/// Browsers send cookies to every port of a computer.
#[tokio::test]
async fn a_browser_stays_connected_to_two_servers_on_one_computer() {
    let (first_dir, second_dir) = (folder(), folder());
    let first = Server::start(first_dir.path());
    let second = Server::start(second_dir.path());
    let at_second = first.device("phone").await.moved_to(&second);
    let pairing = json!({"name": "phone", "join": second.join_token});
    body(at_second.post("/api/pair", pairing).await).await;
    at_second.state().await;
    at_second.moved_to(&first).state().await;
}
