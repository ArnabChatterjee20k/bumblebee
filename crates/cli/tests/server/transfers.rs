use std::fs;

use bumblebee_core::chunk::{self, CHUNK_SIZE};
use serde_json::{Value, json};

use crate::support::{
    Device, Server, body, computer, data, error, everyone, folder, only, refused,
};

#[tokio::test]
async fn a_folder_sent_to_the_computer_lands_in_the_save_folder() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let big = data(CHUNK_SIZE as usize + 5);
    let files: [(&str, &[u8]); 3] = [
        ("trip/a.txt", b"hello"),
        ("trip/deep/big", &big),
        ("trip/empty", b""),
    ];
    let begun = phone.begin(computer(), &files).await;
    assert_eq!(begun["chunkSize"], CHUNK_SIZE);
    assert_eq!(begun["missing"], json!([[0, [0]], [1, [0, 1]]]));
    assert_eq!(begun["transfer"]["label"], "trip");
    assert_eq!(begun["transfer"]["recipient"], computer());
    phone.upload(&begun, &files).await;

    let state = phone.state().await;
    let transfer = &state["transfers"][0];
    assert_eq!(transfer["complete"], true);
    assert_eq!(transfer["received"], transfer["size"]);
    // A phone learns the names to look for, but not where the folder is.
    assert_eq!(transfer["savedAs"], "trip");
    let name = dir.path().file_name().unwrap().to_str().unwrap();
    assert_eq!(state["saveFolder"], name);
    assert!(!state.to_string().contains(dir.path().to_str().unwrap()));
    for (path, content) in files {
        assert_eq!(fs::read(dir.path().join(path)).unwrap(), content);
    }
}

#[tokio::test]
async fn an_upload_goes_on_after_the_server_was_killed() {
    let dir = folder();
    let mut server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let big = data(3 * CHUNK_SIZE as usize + 9);
    let files: [(&str, &[u8]); 1] = [("film.mp4", &big)];
    let begun = phone.begin(computer(), &files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(phone.send_chunk(id, 0, 2, &big).await.status(), 204);
    server.kill();
    assert!(!dir.path().join("film.mp4").exists());

    let server = Server::start(dir.path());
    // The browser's session still counts.
    let phone = phone.moved_to(&server);
    let again = phone.begin(computer(), &files).await;
    assert_eq!(again["transfer"]["id"], id);
    assert_eq!(again["missing"], json!([[0, [0, 1, 3]]]));
    let progress = body(phone.get(&format!("/api/transfers/{id}")).await).await;
    assert_eq!(progress["missing"], again["missing"]);
    phone.upload(&again, &files).await;
    assert_eq!(fs::read(dir.path().join("film.mp4")).unwrap(), big);
}

#[tokio::test]
async fn many_small_files_fit_in_one_request_and_repeats_are_harmless() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let names: Vec<String> = (0..300).map(|i| format!("notes/{i}.txt")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), n.as_bytes())).collect();
    let begun = phone.begin(computer(), &files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    let mut frames = Vec::new();
    for (index, (_, content)) in files.iter().enumerate() {
        chunk::encode(index as u32, 0, content, &mut frames);
    }
    for _ in 0..2 {
        assert_eq!(phone.send_frames(id, frames.clone()).await.status(), 204);
    }
    assert_eq!(
        fs::read_to_string(dir.path().join("notes/299.txt")).unwrap(),
        "notes/299.txt"
    );
    assert_eq!(fs::read_dir(dir.path().join("notes")).unwrap().count(), 300);
}

#[tokio::test]
async fn bad_requests_are_explained() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let id = &phone.begin(computer(), &[("a", b"hello")]).await["transfer"]["id"];
    let id = id.as_str().unwrap();
    let mut damaged = Vec::new();
    chunk::encode(0, 0, b"hello", &mut damaged);
    *damaged.last_mut().unwrap() ^= 1;
    assert_eq!(
        error(phone.send_frames(id, damaged).await).await,
        refused(422, "checksum_mismatch")
    );
    for frames in [vec![1, 2, 3], vec![0; 9 * 1024 * 1024 + 1]] {
        assert_eq!(
            error(phone.send_frames(id, frames).await).await,
            refused(400, "invalid")
        );
    }
    for request in [
        json!({"recipient": computer(), "files": []}),
        json!({"recipient": computer(), "files": [{"path": "../a", "size": 1, "modified": 0}]}),
        json!({"recipient": {"kind": "nobody"}, "files": []}),
    ] {
        assert_eq!(
            error(phone.post("/api/transfers", request).await).await,
            refused(400, "invalid")
        );
    }
    let unknown = json!({"recipient": {"kind": "device", "id": "nobody"}, "files": [{"path": "a", "size": 1}]});
    assert_eq!(
        error(phone.post("/api/transfers", unknown).await).await,
        refused(404, "not_found")
    );
    assert_eq!(
        error(phone.get("/api/nothing").await).await,
        refused(404, "not_found")
    );
    assert_eq!(
        error(phone.get("/api/transfers/x").await).await,
        refused(404, "not_found")
    );
}

#[tokio::test]
async fn a_third_device_cannot_touch_what_is_not_for_it() {
    let dir = folder();
    let server = Server::start(dir.path());
    let sender = server.device("sender").await;
    let receiver = server.device("receiver").await;
    let third = server.device("third").await;
    let owner = server.owner().await;
    let private = sender
        .send(only(&receiver), &[("secret.txt", b"secret")])
        .await;
    let saved = sender.send(computer(), &[("report.txt", b"report")]).await;
    let shared = sender.send(everyone(), &[("menu.txt", b"menu")]).await;

    let sees = |state: Value| -> Vec<String> {
        let transfers = state["transfers"].as_array().unwrap().clone();
        let mut ids: Vec<String> = transfers
            .iter()
            .map(|t| t["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    let expect = |ids: &[&String]| {
        let mut ids: Vec<String> = ids.iter().map(ToString::to_string).collect();
        ids.sort();
        ids
    };
    assert_eq!(
        sees(sender.state().await),
        expect(&[&private, &saved, &shared])
    );
    assert_eq!(sees(receiver.state().await), expect(&[&private, &shared]));
    assert_eq!(sees(third.state().await), expect(&[&shared]));
    assert_eq!(sees(owner.state().await), expect(&[&saved, &shared]));

    for path in ["", "/files", "/files/0", "/zip"] {
        let answer = third.get(&format!("/api/transfers/{private}{path}")).await;
        assert_eq!(error(answer).await, refused(404, "not_found"), "{path}");
    }
    let write = third.send_chunk(&private, 0, 0, b"hacked").await;
    assert_eq!(error(write).await, refused(404, "not_found"));
    let write = third.send_chunk(&shared, 0, 0, b"hacked").await;
    assert_eq!(error(write).await, refused(403, "forbidden"));
    let remove = third.delete(&format!("/api/transfers/{private}")).await;
    assert_eq!(error(remove).await, refused(404, "not_found"));
    let remove = third.delete(&format!("/api/transfers/{shared}")).await;
    assert_eq!(error(remove).await, refused(403, "forbidden"));

    // What the computer saved is the owner's now.
    let read_back = sender.get(&format!("/api/transfers/{saved}/files/0")).await;
    assert_eq!(error(read_back).await, refused(403, "forbidden"));
    let read = owner.get(&format!("/api/transfers/{saved}/files/0")).await;
    assert_eq!(read.text().await.unwrap(), "report");

    let read = receiver
        .get(&format!("/api/transfers/{private}/files/0"))
        .await;
    assert_eq!(read.text().await.unwrap(), "secret");
    for (device, id) in [(&receiver, &private), (&sender, &shared), (&owner, &saved)] {
        assert_eq!(
            device
                .delete(&format!("/api/transfers/{id}"))
                .await
                .status(),
            204
        );
    }
    assert!(dir.path().join("report.txt").exists());
    // The owner only tidied the computer's own list.
    assert_eq!(sees(owner.state().await), expect(&[]));
    assert_eq!(sees(sender.state().await), expect(&[&saved]));
}

#[tokio::test]
async fn others_see_whether_an_unfinished_transfer_is_being_sent() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let owner = server.owner().await;
    let big = data(2 * CHUNK_SIZE as usize);
    let files: [(&str, &[u8]); 1] = [("film.mp4", &big)];
    let sending = async || owner.state().await["transfers"][0]["sending"].clone();
    let begun = phone.begin(computer(), &files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(sending().await, true);

    // Another device can't make it look as if it went on.
    let gap = std::time::Duration::from_millis(5500);
    tokio::time::sleep(gap).await;
    assert_eq!(sending().await, false);
    let other = server.device("other").await;
    assert_ne!(other.send_chunk(id, 0, 0, &big).await.status(), 204);
    assert_eq!(sending().await, false);

    assert_eq!(phone.send_chunk(id, 0, 0, &big).await.status(), 204);
    assert_eq!(sending().await, true);
    assert_eq!(phone.send_chunk(id, 0, 1, &big).await.status(), 204);
    assert_eq!(sending().await, false);
}

// Windows does not let a folder that is in use be moved.
#[cfg(unix)]
#[tokio::test]
async fn trouble_with_the_disk_is_not_called_not_found() {
    let dir = folder();
    let drive = dir.path().join("drive");
    let server = Server::start(&drive);
    let phone = server.device("phone").await;
    let id = phone.begin(computer(), &[("a", b"hello")]).await["transfer"]["id"].clone();
    let id = id.as_str().unwrap();
    fs::rename(&drive, dir.path().join("elsewhere")).unwrap();
    assert_eq!(
        error(phone.send_chunk(id, 0, 0, b"hello").await).await,
        refused(503, "save_folder_missing")
    );
    // The page goes on by itself when the drive is back.
    fs::rename(dir.path().join("elsewhere"), &drive).unwrap();
    assert_eq!(phone.send_chunk(id, 0, 0, b"hello").await.status(), 204);

    let shared = phone.send(everyone(), &[("b", b"hello")]).await;
    fs::remove_file(drive.join(format!(".bumblebee/incoming/{shared}/0"))).unwrap();
    for path in ["files/0", "zip"] {
        let answer = phone.get(&format!("/api/transfers/{shared}/{path}")).await;
        assert_eq!(error(answer).await, refused(404, "not_found"));
    }
}

#[tokio::test]
async fn a_file_that_cannot_be_saved_is_reported_and_the_rest_arrives() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let files: [(&str, &[u8]); 3] = [("d/x", b"1"), ("d/x/y", b"2"), ("d/z", b"3")];
    let id = phone.send(computer(), &files).await;
    let transfer = &phone.state().await["transfers"][0];
    assert_eq!(
        (&transfer["complete"], &transfer["problems"]),
        (&json!(true), &json!(1))
    );
    let listed = body(phone.get(&format!("/api/transfers/{id}/files")).await).await;
    assert_eq!(listed[1]["complete"], false);
    assert!(listed[1]["problem"].as_str().is_some_and(|p| !p.is_empty()));
    assert_eq!(listed[2]["problem"], Value::Null);
    assert_eq!(fs::read(dir.path().join("d/z")).unwrap(), b"3");

    // It is saved by itself once nothing is in the way.
    fs::remove_file(dir.path().join("d/x")).unwrap();
    let saved = dir.path().join("d/x/y");
    for _ in 0..300 {
        if saved.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(phone.state().await["transfers"][0]["problems"], 0);
    assert_eq!(fs::read(saved).unwrap(), b"2");
}

#[cfg(unix)]
#[tokio::test]
async fn a_save_folder_that_refuses_files_is_explained_to_sender_and_owner() {
    use std::os::unix::fs::PermissionsExt;
    let dir = folder();
    let allow = |folder: &str, mode| {
        let path = dir.path().join(folder);
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    };
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let owner = server.owner().await;
    let place = dir.path().to_str().unwrap();
    for (round, folder) in [".", ".bumblebee/incoming"].into_iter().enumerate() {
        let name = format!("trip/{round}");
        let begun = phone.begin(computer(), &[(&name, b"hello")]).await;
        let id = begun["transfer"]["id"].as_str().unwrap();
        let part = dir.path().join(format!(".bumblebee/incoming/{id}"));
        allow(folder, 0o555);
        fs::set_permissions(&part, fs::Permissions::from_mode(0o555)).unwrap();
        if fs::write(dir.path().join(folder).join("try"), "").is_ok() {
            eprintln!("skipped: this user may write anywhere");
            return;
        }
        // It would also answer like this to a second try, or when asked how far it is.
        for _ in 0..2 {
            let answer = phone.send_chunk(id, 0, 0, b"hello").await;
            assert_eq!(answer.status(), 503);
            let answer: Value = answer.json().await.unwrap();
            assert_eq!(answer["code"], "save_folder_locked");
            let message = answer["message"].as_str().unwrap();
            assert!(message.contains("can’t save into its folder"), "{message}");
            assert!(!message.contains(place) && !message.contains("os error"));
        }
        let state = phone.state().await;
        assert_eq!(state["transfers"][0]["complete"], false);
        assert_eq!(state["saveProblem"], Value::Null);
        let told = owner.state().await["saveProblem"].clone();
        assert!(told.as_str().is_some_and(|t| t.contains(place)), "{told}");

        allow(folder, 0o755);
        fs::set_permissions(&part, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(phone.send_chunk(id, 0, 0, b"hello").await.status(), 204);
        assert_eq!(owner.state().await["saveProblem"], Value::Null);
        assert_eq!(phone.state().await["transfers"][0]["problems"], 0);
    }
    assert_eq!(fs::read(dir.path().join("trip/0")).unwrap(), b"hello");
    assert_eq!(fs::read(dir.path().join("trip (1)/1")).unwrap(), b"hello");
}

/// A drive that is really plugged in and out, which only an administrator may do.
#[cfg(target_os = "linux")]
struct Drive(std::path::PathBuf);

#[cfg(target_os = "linux")]
impl Drive {
    fn plug_in(place: std::path::PathBuf) -> Self {
        fs::create_dir_all(&place).unwrap();
        let options = "mode=777,size=20m";
        administrate(&["mount", "-t", "tmpfs", "-o", options, "drive"], &place);
        Self(place)
    }

    /// Leaves not a single byte.
    fn fill(&self) {
        use std::io::Write;
        let path = self.0.join("other things");
        let mut options = fs::File::options();
        let mut file = options.create(true).append(true).open(path).unwrap();
        while file.write(&[0; 4096]).is_ok_and(|written| written > 0) {}
    }
}

/// Pulls it out while it is in use.
#[cfg(target_os = "linux")]
impl Drop for Drive {
    fn drop(&mut self) {
        administrate(&["umount", "--lazy"], &self.0);
    }
}

#[cfg(target_os = "linux")]
fn administrate(command: &[&str], place: &std::path::Path) {
    let mut sudo = std::process::Command::new("sudo");
    let status = sudo.arg("-n").args(command).arg(place).status();
    assert!(status.unwrap().success(), "{command:?} did not work");
}

#[cfg(target_os = "linux")]
fn copy(from: &std::path::Path, to: &std::path::Path) {
    let mut cp = std::process::Command::new("cp");
    let status = cp.arg("--archive").arg(from).arg(to).status();
    assert!(status.unwrap().success());
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "needs sudo to plug in a drive"]
async fn an_upload_goes_on_after_the_drive_was_plugged_in_again() {
    let dir = folder();
    let place = dir.path().join("drive");
    let drive = Drive::plug_in(place.clone());
    let save_dir = place.join("save");
    // The computer's own things are not on the drive.
    let config = dir.path().join("config");
    let mut server = Server::start_on(&config, &save_dir, &[]);
    let phone = server.device("phone").await;
    let files: [(&str, &[u8]); 2] = [("trip/a", b"first"), ("trip/b", b"second")];
    let begun = phone.begin(computer(), &files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(phone.send_chunk(id, 0, 0, b"first").await.status(), 204);

    // What is on a real drive does not change while it is out.
    copy(&save_dir, &dir.path().join("kept"));
    drop(drive);
    assert_eq!(
        error(phone.send_chunk(id, 1, 0, b"second").await).await,
        refused(503, "save_folder_missing")
    );
    let _drive = Drive::plug_in(place);
    copy(&dir.path().join("kept"), &save_dir);

    assert_eq!(phone.send_chunk(id, 1, 0, b"second").await.status(), 204);
    assert_eq!(phone.state().await["transfers"][0]["complete"], true);
    for (path, content) in files {
        assert_eq!(fs::read(save_dir.join(path)).unwrap(), content);
    }
    // It was written down on this drive, not on the one that is gone.
    server.kill();
    let server = Server::start_on(&config, &save_dir, &[]);
    let phone = phone.moved_to(&server);
    assert_eq!(phone.state().await["transfers"][0]["complete"], true);
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "needs sudo to plug in a drive"]
async fn transfers_can_be_removed_from_a_full_drive_that_was_plugged_in() {
    let dir = folder();
    let place = dir.path().join("drive");
    let drive = Drive::plug_in(place.clone());
    let config = dir.path().join("config");
    let server = Server::start_on(&config, &place.join("save"), &[]);
    let (phone, owner) = (server.device("phone").await, server.owner().await);
    let letter = phone.send(computer(), &[("letter", b"dear")]).await;
    let film = data(2 * CHUNK_SIZE as usize);
    let begun = phone.begin(computer(), &[("film", &film)]).await;
    let unfinished = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(
        phone.send_chunk(unfinished, 0, 0, &film).await.status(),
        204
    );
    // The last two only tidy their own list, until nobody has the letter there any more. The space
    // kept for this is used up by the first of them, and what it left is enough for the other.
    for (device, id) in [(&phone, unfinished), (&phone, &letter), (&owner, &letter)] {
        if device.id == phone.id {
            drive.fill();
        }
        let removed = device.delete(&format!("/api/transfers/{id}")).await;
        assert_eq!(removed.status(), 204, "{}", removed.text().await.unwrap());
        let part = place.join("save/.bumblebee/incoming").join(id);
        assert!(!part.exists());
    }
    for device in [&phone, &owner] {
        assert_eq!(device.state().await["transfers"], json!([]));
    }
    assert_eq!(fs::read(place.join("save/letter")).unwrap(), b"dear");
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "needs sudo to plug in a drive"]
async fn the_owner_hears_that_a_drive_that_was_plugged_in_is_full() {
    let dir = folder();
    let place = dir.path().join("drive");
    let drive = Drive::plug_in(place.clone());
    let config = dir.path().join("config");
    let server = Server::start_on(&config, &place.join("save"), &[]);
    let (phone, owner) = (server.device("phone").await, server.owner().await);
    let film = data(CHUNK_SIZE as usize);
    let begun = phone.begin(computer(), &[("film", &film)]).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    drive.fill();
    assert_eq!(owner.state().await["saveProblem"], Value::Null);
    assert_eq!(
        error(phone.send_chunk(id, 0, 0, &film).await).await,
        refused(507, "disk_full")
    );
    let told = owner.state().await["saveProblem"].clone();
    let told = told.as_str().unwrap();
    assert!(told.contains("full"), "{told}");
    assert!(told.contains(place.to_str().unwrap()), "{told}");
    assert_eq!(phone.state().await["saveProblem"], Value::Null);

    fs::remove_file(place.join("other things")).unwrap();
    assert_eq!(owner.state().await["saveProblem"], Value::Null);
    assert_eq!(phone.send_chunk(id, 0, 0, &film).await.status(), 204);
}

#[tokio::test]
async fn removing_from_the_list_only_changes_the_list_of_that_side() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (phone, owner) = (server.device("phone").await, server.owner().await);
    let count = async |device: &Device| {
        let state = device.state().await;
        state["transfers"].as_array().unwrap().len()
    };
    for (first, second) in [(&phone, &owner), (&owner, &phone)] {
        let id = phone.send(computer(), &[("note", b"hello")]).await;
        let path = format!("/api/transfers/{id}");
        assert_eq!(first.delete(&path).await.status(), 204);
        assert_eq!((count(first).await, count(second).await), (0, 1));
        let gone = first.get(&path).await;
        assert_eq!(error(gone).await, refused(404, "not_found"));
        assert_eq!(second.delete(&path).await.status(), 204);
        assert_eq!(count(second).await, 0);
    }
    assert!(dir.path().join("note").exists());

    // Before it is there, removing means stopping.
    let begun = phone.begin(computer(), &[("late", b"hello")]).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    phone.delete(&format!("/api/transfers/{id}")).await;
    assert_eq!(count(&owner).await, 0);
}
