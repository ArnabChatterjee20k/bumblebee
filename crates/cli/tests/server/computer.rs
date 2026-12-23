//! What stays the same on one computer when the save folder changes.

use std::fs;

use serde_json::json;

use crate::support::{Server, body, error, everyone, folder, only, refused};

#[tokio::test]
async fn another_save_folder_keeps_the_pin_and_the_connected_devices() {
    let (config, first_dir, second_dir) = (folder(), folder(), folder());
    let first = Server::start_on(config.path(), first_dir.path(), &[]);
    let phone = first.device("phone").await;
    let pin = first.pin.clone();
    drop(first);
    let second = Server::start_on(config.path(), second_dir.path(), &[]);
    assert_eq!(second.pin, pin);
    let phone = phone.moved_to(&second);
    assert_eq!(phone.state().await["me"]["id"], phone.id.as_str());
    phone
        .send(json!({"kind": "computer"}), &[("a", b"a")])
        .await;
    assert_eq!(fs::read(second_dir.path().join("a")).unwrap(), b"a");
}

#[tokio::test]
async fn two_servers_side_by_side_agree_on_the_pin_and_the_devices() {
    let (config, first_dir, second_dir) = (folder(), folder(), folder());
    let first = Server::start_on(config.path(), first_dir.path(), &[]);
    let second = Server::start_on(config.path(), second_dir.path(), &[]);
    let guest = Server::start_on(config.path(), folder().path(), &["--pin", "guest"]);
    let owner = first.owner().await;
    body(owner.put("/api/settings", json!({"pin": "honey"})).await).await;
    let late = second.stranger();
    let old = json!({"name": "late", "pin": second.pin});
    let answer = late.post("/api/pair", old).await;
    assert_eq!(error(answer).await, refused(403, "wrong_pin"));
    body(
        late.post("/api/pair", json!({"name": "late", "pin": "honey"}))
            .await,
    )
    .await;
    let own = json!({"name": "guest", "pin": "guest"});
    body(guest.stranger().post("/api/pair", own).await).await;

    // Removed at the first, a device is out at the second, and so is what it sent there.
    let (phone, tablet) = (second.device("phone").await, second.device("tablet").await);
    phone.send(everyone(), &[("a", b"a")]).await;
    tablet.send(only(&phone), &[("b", b"b")]).await;
    tablet.send(everyone(), &[("c", b"c")]).await;
    let removed = owner.delete(&format!("/api/devices/{}", phone.id)).await;
    assert_eq!(removed.status(), 204);
    let answer = phone.get("/api/state").await;
    assert_eq!(error(answer).await, refused(401, "unauthorized"));
    drop(second);
    let second = Server::start_on(config.path(), second_dir.path(), &[]);
    let tablet = tablet.moved_to(&second);
    let left = tablet.state().await["transfers"].clone();
    assert_eq!(left.as_array().unwrap().len(), 1);
    assert_eq!(left[0]["label"], "c");
}

/// A service may only be allowed to write to its save folder.
#[tokio::test]
async fn without_a_usable_config_folder_everything_is_in_the_save_folder() {
    let (config, dir) = (folder(), folder());
    let file = config.path().join("file");
    fs::write(&file, "").unwrap();
    let first = Server::start_on(&file, dir.path(), &[]);
    let phone = first.device("phone").await;
    let pin = first.pin.clone();
    drop(first);
    let second = Server::start_on(&file, dir.path(), &[]);
    assert_eq!(second.pin, pin);
    phone.moved_to(&second).state().await;
}
