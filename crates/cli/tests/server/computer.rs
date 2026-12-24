//! What stays the same on one computer when the save folder changes.

use std::fs;
use std::time::Duration;

use serde_json::{Value, json};

use crate::support::{Device, Server, body, error, everyone, folder, only, refused};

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
    let (phone, tablet) = (second.device("phone").await, second.device("tablet").await);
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

#[tokio::test]
async fn a_device_let_in_without_a_pin_enters_it_once_when_there_is_one() {
    let (config, dir, other_dir) = (folder(), folder(), folder());
    let pinless = Server::start_on(config.path(), dir.path(), &["--no-pin"]);
    let nothing = |name: &str| json!({"name": name});
    let phone = pinless.stranger();
    let answer = body(phone.post("/api/pair", nothing("Anna's phone")).await).await;
    let id = answer["device"]["id"].as_str().unwrap().to_string();
    let link = pinless.device("came by link").await;
    let owner = pinless.owner().await;
    let files: &[(&str, &[u8])] = &[("a", b"a")];
    let begun = phone.begin(json!({"kind": "computer"}), files).await;
    let info = async |device: &Device| body(device.get("/api/info").await).await["knownAs"].clone();
    assert_eq!(info(&phone).await, Value::Null, "it is connected");

    // Side by side, it only counts where no PIN is asked for.
    let strict = Server::start_on(config.path(), other_dir.path(), &[]);
    let (phone, link) = (phone.moved_to(&strict), link.moved_to(&strict));
    for device in [&phone, &link] {
        let answer = device.get("/api/state").await;
        assert_eq!(error(answer).await, refused(401, "unauthorized"));
    }
    owner.moved_to(&strict).state().await;
    let phone = phone.moved_to(&pinless);
    assert_eq!(phone.state().await["me"]["id"], id.as_str());

    drop((pinless, strict));
    let strict = Server::start_on(config.path(), dir.path(), &[]);
    let phone = phone.moved_to(&strict);
    assert_eq!(info(&phone).await, "Anna's phone");
    assert_eq!(info(&strict.stranger()).await, Value::Null);
    let answer = phone.post("/api/pair", nothing("Anna's phone")).await;
    assert_eq!(error(answer).await, refused(403, "wrong_pin"));
    let pin = json!({"name": "Anna's phone", "pin": strict.pin});
    let answer = body(phone.post("/api/pair", pin).await).await;
    assert_eq!(answer["device"]["id"], id.as_str());
    assert_eq!(answer["device"]["name"], "Anna's phone");
    let again = phone.begin(json!({"kind": "computer"}), files).await;
    assert_eq!(again["transfer"]["id"], begun["transfer"]["id"]);

    // Once is enough.
    drop(strict);
    let strict = Server::start_on(config.path(), dir.path(), &[]);
    phone.moved_to(&strict).state().await;
}

#[tokio::test]
async fn turning_the_pin_on_disconnects_who_came_without_one() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (owner, known) = (server.owner().await, server.device("known").await);
    let set = async |pin: Value| {
        body(owner.put("/api/settings", json!({"pin": pin})).await).await;
    };
    set(Value::Null).await;
    let phone = server.stranger();
    body(phone.post("/api/pair", json!({"name": "phone"})).await).await;
    phone.state().await;
    set("honey".into()).await;
    let answer = phone.get("/api/state").await;
    assert_eq!(error(answer).await, refused(401, "unauthorized"));
    known.state().await;
    set(Value::Null).await;
    phone.state().await;
}

#[tokio::test]
async fn a_new_pin_ends_the_links_of_every_bumblebee_on_the_computer_once() {
    let (config, first_dir, second_dir) = (folder(), folder(), folder());
    let first = Server::start_on(config.path(), first_dir.path(), &[]);
    let second = Server::start_on(config.path(), second_dir.path(), &[]);
    let (owner, other_owner) = (first.owner().await, second.owner().await);
    let link = async |owner: &Device| {
        let settings = body(owner.get("/api/settings").await).await;
        settings["urls"][0].as_str().unwrap().to_string()
    };
    let enter = async |server: &Server, link: &str| {
        let join = link.split_once("#join=").unwrap().1;
        let request = json!({"name": "late", "join": join});
        server.stranger().post("/api/pair", request).await
    };
    let old = [link(&owner).await, link(&other_owner).await];
    let settings = body(owner.put("/api/settings", json!({"pin": "honey"})).await).await;
    let new = settings["urls"][0].as_str().unwrap();
    for (server, old) in [(&first, &old[0]), (&second, &old[1])] {
        let answer = enter(server, old).await;
        assert_eq!(error(answer).await, refused(403, "wrong_pin"));
    }

    // Longer than it takes to look at what others changed: the one on the page stays right.
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(link(&owner).await, new);
    body(enter(&first, new).await).await;
    let other_new = link(&other_owner).await;
    assert_ne!(other_new, old[1]);
    body(enter(&second, &other_new).await).await;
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
