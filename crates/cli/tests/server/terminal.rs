//! What people read in the terminal, attached to one and not.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use bumblebee_core::chunk::CHUNK_SIZE;
use reqwest::Method;
use serde_json::json;

use crate::support::{Device, Server, body, computer, data, everyone, folder, only};

async fn download(device: &Device, path: &str, range: Option<&str>) {
    let mut request = device.request(Method::GET, path);
    if let Some(range) = range {
        request = request.header("range", range);
    }
    let answer = request.send().await.unwrap();
    assert!(answer.status().is_success());
    answer.bytes().await.unwrap();
}

#[tokio::test]
async fn it_says_what_devices_send_and_download() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("Riya's\u{202e} phone").await;
    assert_eq!(server.next_line(), "Riya's phone connected");
    let tablet = server.device("tablet").await;
    assert_eq!(server.next_line(), "tablet connected");

    let trip: &[(&str, &[u8])] = &[("trip/a", b"12345"), ("trip/b", b"67890"), ("trip/c", b"")];
    phone.send(computer(), trip).await;
    assert_eq!(server.next_line(), "Riya's phone sent trip (3 files, 10 B)");
    phone.send(computer(), trip).await;
    assert_eq!(
        server.next_line(),
        "Riya's phone sent trip (3 files, 10 B), saved as trip (1)"
    );
    phone.send(only(&tablet), &[("song", b"la")]).await;
    assert_eq!(
        server.next_line(),
        "Riya's phone sent song (2 B) for tablet"
    );
    let film = vec![1; 2_500_000];
    let id = phone
        .send(everyone(), &[("film", &film), ("note", b"hi")])
        .await;
    assert_eq!(
        server.next_line(),
        "Riya's phone sent film and 1 more (2 files, 2.5 MB) for every device"
    );

    // Browsers get large files in parts, in any order, and go on after a lost connection.
    let path = format!("/api/transfers/{id}/files/0");
    download(&tablet, &path, Some("bytes=1000000-")).await;
    download(&tablet, &path, Some("bytes=0-500000")).await;
    download(&tablet, &path, Some("bytes=400000-1100000")).await;
    assert_eq!(server.next_line(), "tablet downloaded film");
    download(&tablet, &format!("/api/transfers/{id}/zip"), None).await;
    assert_eq!(server.next_line(), "tablet downloaded film and 1 more");
}

#[tokio::test]
async fn a_sender_learns_who_has_the_files() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    let tablet = server.device("tablet").await;
    let laptop = server.device("laptop").await;
    for name in ["phone", "tablet", "laptop"] {
        assert_eq!(server.next_line(), format!("{name} connected"));
    }
    let files: &[(&str, &[u8])] = &[("a", b"one"), ("b", b"two")];
    let id = phone.send(everyone(), files).await;
    server.next_line();
    let has_it =
        async |device: &Device| device.state().await["transfers"][0]["downloadedBy"].take();
    assert_eq!(has_it(&phone).await, json!([]));

    // One file after the other is as good as all in one, but only once all are there.
    download(&tablet, &format!("/api/transfers/{id}/files/0"), None).await;
    assert_eq!(server.next_line(), "tablet downloaded a");
    download(&tablet, &format!("/api/transfers/{id}/files/0"), None).await;
    assert_eq!(server.next_line(), "tablet downloaded a");
    assert_eq!(has_it(&phone).await, json!([]));
    download(&tablet, &format!("/api/transfers/{id}/files/1"), None).await;
    assert_eq!(server.next_line(), "tablet downloaded b");
    assert_eq!(has_it(&phone).await, json!([tablet.id]));

    download(&laptop, &format!("/api/transfers/{id}/zip"), None).await;
    assert_eq!(server.next_line(), "laptop downloaded a and 1 more");
    let mut both = [&tablet.id, &laptop.id];
    both.sort();
    assert_eq!(has_it(&phone).await, json!(both));
    // It is nobody else's business.
    assert_eq!(has_it(&laptop).await, json!(null));

    let owner = server.owner().await;
    owner.delete(&format!("/api/devices/{}", tablet.id)).await;
    assert_eq!(has_it(&phone).await, json!([laptop.id]));
}

/// A device, and its cookie for requests written by hand.
async fn tablet(server: &Server) -> (Device, String) {
    let tablet = server.stranger();
    let pairing = json!({"name": "tablet", "join": server.join_token});
    let answer = tablet.post("/api/pair", pairing).await;
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    let cookie = cookie.split(';').next().unwrap().to_string();
    assert_eq!(server.next_line(), "tablet connected");
    (tablet, cookie)
}

/// Asks for the first file, but reads only the beginning.
fn begin_download(server: &Server, cookie: &str, id: &str) -> TcpStream {
    let mut stream = TcpStream::connect(server.url.strip_prefix("http://").unwrap()).unwrap();
    let request = format!(
        "GET /api/transfers/{id}/files/0 HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).unwrap();
    stream.read_exact(&mut [0; 700]).unwrap();
    stream
}

/// Only then is it safe to press Ctrl-C.
#[tokio::test(flavor = "multi_thread")]
async fn it_says_downloaded_only_when_the_browser_has_all_of_it() {
    let dir = folder();
    let server = Server::start(dir.path());
    let (tablet, cookie) = tablet(&server).await;
    let photo = vec![1; 2_000_000];
    let id = tablet.send(everyone(), &[("photo", &photo)]).await;
    assert!(server.next_line().starts_with("tablet sent photo"));
    let begin = || begin_download(&server, &cookie, &id);
    // One leaves early, the other has yet to read what is on its way.
    drop(begin());
    let mut slow = begin();
    tokio::time::sleep(Duration::from_secs(3)).await;
    // Anything about the photo would come before this.
    server.device("phone").await;
    assert_eq!(server.next_line(), "phone connected");
    slow.read_to_end(&mut Vec::new()).unwrap();
    drop(slow);
    assert_eq!(server.next_line(), "tablet downloaded photo");
}

#[tokio::test]
async fn it_says_that_the_pin_changed_but_not_what_it_is() {
    let dir = folder();
    let server = Server::start(dir.path());
    let owner = server.owner().await;
    assert_eq!(server.next_line(), "desk connected");
    body(owner.put("/api/settings", json!({"pin": "honey"})).await).await;
    assert_eq!(
        server.next_line(),
        "The PIN and the link for new devices have changed. The settings on the page show them"
    );
}

#[tokio::test]
async fn it_says_that_the_pin_changed_at_another_bumblebee_on_this_computer() {
    let (config, one, other) = (folder(), folder(), folder());
    let one = Server::start_on(config.path(), one.path(), &[]);
    let other = Server::start_on(config.path(), other.path(), &[]);
    let owner = one.owner().await;
    body(owner.put("/api/settings", json!({"pin": "honey"})).await).await;
    let told = other.next_line();
    assert!(told.starts_with("The PIN and the link"), "{told}");
}

#[tokio::test]
async fn it_says_that_a_device_entered_the_pin_it_did_not_need_before() {
    let dir = folder();
    let server = Server::start(dir.path());
    let owner = server.owner().await;
    let set = async |pin| body(owner.put("/api/settings", json!({"pin": pin})).await).await;
    set(None).await;
    let phone = server.stranger();
    body(phone.post("/api/pair", json!({"name": "phone"})).await).await;
    set(Some("honey")).await;
    let entered = json!({"name": "phone", "pin": "honey"});
    body(phone.post("/api/pair", entered).await).await;
    let lines: Vec<String> = (0..5).map(|_| server.next_line()).collect();
    assert_eq!(lines[2], "phone connected");
    assert!(lines[3].starts_with("The PIN and the link"), "{lines:?}");
    assert_eq!(lines[4], "phone connected");
}

/// Windows does not rename a folder while files in it are open.
#[cfg(unix)]
#[tokio::test]
async fn it_says_that_the_save_folder_is_gone_although_nobody_sends() {
    let dir = folder();
    let (place, elsewhere) = (dir.path().join("save"), dir.path().join("moved"));
    let server = Server::start_on(&dir.path().join("config"), &place, &[]);
    let owner = server.owner().await;
    assert_eq!(server.next_line(), "desk connected");
    assert!(owner.state().await["saveProblem"].is_null());

    fs::rename(&place, &elsewhere).unwrap();
    assert_eq!(
        server.next_line(),
        "The save folder “save” can’t be reached. If it is on a drive, connect it again."
    );
    for _ in 0..2 {
        let told = owner.state().await["saveProblem"].clone();
        assert!(told.as_str().unwrap().contains(place.to_str().unwrap()));
        fs::rename(&elsewhere, &place).unwrap();
        assert!(owner.state().await["saveProblem"].is_null());
        // Long enough to notice that it is there again, and then that it is gone.
        tokio::time::sleep(Duration::from_secs(4)).await;
        fs::rename(&place, &elsewhere).unwrap();
        tokio::time::sleep(Duration::from_secs(4)).await;
    }
    // A drive that comes and goes does not fill the terminal.
    fs::rename(&elsewhere, &place).unwrap();
    server.device("phone").await;
    assert_eq!(server.next_line(), "phone connected");
}

/// Whoever writes to a terminal that stands still, as after Ctrl-S, has to wait.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn it_says_what_has_to_be_fixed_but_no_device_waits_for_the_terminal() {
    let dir = folder();
    let place = dir.path().join("save");
    let config = dir.path().join("config");
    let (_terminal, mut full) = std::io::pipe().unwrap();
    full.write_all(&[b' '; 65_536]).unwrap();
    let server = Server::launch(&["serve", "--dir", place.to_str().unwrap()], |command| {
        command.env("BUMBLEBEE_CONFIG_DIR", &config).stderr(full);
    });
    let phone = server.device("phone").await;
    assert_eq!(server.next_line(), "phone connected");
    let begun = phone.begin(computer(), &[("note", b"hi")]).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    fs::rename(&place, dir.path().join("moved")).unwrap();
    for _ in 0..2 {
        let sent = phone.send_chunk(id, 0, 0, b"hi");
        let answer = tokio::time::timeout(Duration::from_secs(5), sent).await;
        assert_eq!(answer.expect("no answer").status(), 503);
    }
    assert_eq!(
        server.next_line(),
        "The save folder “save” can’t be reached. If it is on a drive, connect it again."
    );
    // Not again for every try.
    server.device("tablet").await;
    assert_eq!(server.next_line(), "tablet connected");
}

#[tokio::test]
async fn it_says_when_not_everything_could_be_saved() {
    let dir = folder();
    let server = Server::start(dir.path());
    let phone = server.device("phone").await;
    assert_eq!(server.next_line(), "phone connected");
    let files: &[(&str, &[u8])] = &[("trip/a", b"a"), ("trip/day/b", b"b")];
    let begun = phone.begin(computer(), files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    phone.send_chunk(id, 0, 0, b"a").await;
    fs::write(dir.path().join("trip/day"), "in the way").unwrap();
    phone.send_chunk(id, 1, 0, b"b").await;
    assert_eq!(
        server.next_line(),
        "phone sent trip (2 files, 2 B), but 1 file could not be saved. The page says why"
    );
}

#[tokio::test]
async fn send_says_who_downloaded_and_ends_when_the_offer_is_removed() {
    let (dir, source) = (folder(), folder());
    let letter = source.path().join("letter");
    fs::write(&letter, "dear").unwrap();
    let (letter, dir) = (letter.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut host = Server::run(&["send", letter, "--dir", dir]);
    let mut guest = Server::run(&["send", letter, "--dir", dir]);
    assert_eq!(host.next_line(), "Also offering letter (1 file)");
    let owner = host.owner().await;
    assert_eq!(host.next_line(), "desk connected");

    let transfers = owner.state().await["transfers"].clone();
    // The newest comes first.
    let offers = [&transfers[0]["id"], &transfers[1]["id"]].map(|id| id.as_str().unwrap());
    let get = async |id: &str| {
        download(&owner, &format!("/api/transfers/{id}/files/0"), None).await;
        assert_eq!(host.next_line(), "desk downloaded letter");
    };
    let remove = async |id: &str| {
        let removed = owner.delete(&format!("/api/transfers/{id}")).await;
        assert_eq!(removed.status(), 204);
    };
    let removed = "letter was removed on the page and is no longer offered";

    get(offers[0]).await;
    assert_eq!(guest.next_line(), "desk downloaded letter");
    remove(offers[0]).await;
    assert_eq!(guest.next_line(), removed);
    assert!(guest.wait().success());
    assert_eq!(host.next_line(), removed);
    assert_eq!(host.next_line(), "Still offered: letter (1 file)");

    get(offers[1]).await;
    remove(offers[1]).await;
    assert_eq!(host.next_line(), removed);
    assert_eq!(
        host.next_line(),
        "Nothing is offered any more, so bumblebee stops"
    );
    assert!(host.wait().success());
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_the_last_offer_lets_running_transfers_finish() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; 30_000_000]).unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::run(&["send", film, "--dir", dir]);
    let (tablet, cookie) = tablet(&server).await;
    let owner = server.owner().await;
    assert_eq!(server.next_line(), "desk connected");
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();

    let mut downloading = begin_download(&server, &cookie, offer);
    let photos: [(&str, &[u8]); 2] = [("a", b"1"), ("b", b"2")];
    let begun = tablet.begin(computer(), &photos).await;
    let upload = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(tablet.send_chunk(upload, 0, 0, b"1").await.status(), 204);
    owner.delete(&format!("/api/transfers/{offer}")).await;
    assert!(server.next_line().starts_with("film was removed"));
    assert_eq!(
        server.next_line(),
        "Nothing is offered any more. bumblebee stops when the running transfers are finished"
    );

    tokio::time::sleep(Duration::from_secs(4)).await;
    let mut rest = Vec::new();
    downloading.read_to_end(&mut rest).unwrap();
    drop(downloading);
    assert!(rest.len() > 29_990_000, "{}", rest.len());
    assert_eq!(server.next_line(), "tablet downloaded film");
    assert_eq!(tablet.send_chunk(upload, 1, 0, b"2").await.status(), 204);
    assert!(server.next_line().starts_with("tablet sent a and 1 more"));
    assert_eq!(
        server.next_line(),
        "All transfers are finished, so bumblebee stops"
    );
    // The page of the computer asks every 1.5 seconds, and shows this until the end.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(owner.state().await["transfers"][0]["complete"], true);
    assert!(server.wait().success());
}

/// The browser may have paused it, or the phone is gone: that looks the same for a long time.
#[tokio::test(flavor = "multi_thread")]
async fn send_says_which_download_it_waits_for() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; 30_000_000]).unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::launch(&["send", film, "--dir", dir], |command| {
        command.env("BUMBLEBEE_MAX_PAUSE_SECONDS", "1");
    });
    let (tablet, cookie) = tablet(&server).await;
    let owner = server.owner().await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();
    // This one was cancelled, so nobody waits for it.
    let phone = server.device("phone").await;
    let path = format!("/api/transfers/{offer}/files/0");
    assert!(phone.get(&path).await.chunk().await.unwrap().is_some());
    let mut downloading = begin_download(&server, &cookie, offer);
    owner.delete(&format!("/api/transfers/{offer}")).await;
    while !server
        .next_line()
        .starts_with("Nothing is offered any more. ")
    {}

    let still = "tablet's download of film stands still. It may be paused, or tablet lost its connection. bumblebee keeps waiting; Ctrl-C stops it";
    assert_eq!(server.next_line(), still);
    // It is said only once.
    tokio::time::sleep(Duration::from_secs(2)).await;
    server.device("laptop").await;
    assert_eq!(server.next_line(), "laptop connected");
    // Going on still works. This client waits for the server to close the connection, which can
    // count as standing still with this short limit.
    downloading.read_to_end(&mut Vec::new()).unwrap();
    drop(downloading);
    let mut line = server.next_line();
    while line == still {
        line = server.next_line();
    }
    assert_eq!(line, "tablet downloaded film");
    assert!(server.next_line().starts_with("phone did not get all"));
    assert!(server.next_line().ends_with("so bumblebee stops"));
    assert!(server.wait().success());
}

#[tokio::test(flavor = "multi_thread")]
async fn send_does_not_say_that_a_device_misses_what_it_has() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; 30_000_000]).unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::launch(&["send", film, "--dir", dir], |command| {
        command.env("BUMBLEBEE_MAX_PAUSE_SECONDS", "1");
    });
    let (tablet, cookie) = tablet(&server).await;
    let owner = server.owner().await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();
    // The first connection hangs, and the browser goes on over another one.
    let hanging = begin_download(&server, &cookie, offer);
    let rest = reqwest::Client::new()
        .get(format!("{}/api/transfers/{offer}/files/0", server.url))
        .header("cookie", &cookie)
        .header("range", "bytes=700-")
        .send()
        .await
        .unwrap();
    assert_eq!(rest.bytes().await.unwrap().len(), 29_999_300);
    while server.next_line() != "tablet downloaded film" {}
    owner.delete(&format!("/api/transfers/{offer}")).await;
    while !server
        .next_line()
        .starts_with("Nothing is offered any more. ")
    {}
    assert_eq!(
        server.next_line(),
        "tablet has all of film, but one more download of it is open and stands still. bumblebee keeps waiting; Ctrl-C stops it"
    );
    drop(hanging);
    assert_eq!(
        server.next_line(),
        "All transfers are finished, so bumblebee stops"
    );
    assert!(server.wait().success());
}

/// The end of `send` with a film, after `meanwhile` and removing the film on the page.
async fn end_of_send(size: usize, meanwhile: impl AsyncFnOnce(&Server, &str, &str)) -> Vec<String> {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; size]).unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::run(&["send", film, "--dir", dir]);
    let (tablet, cookie) = tablet(&server).await;
    let owner = server.owner().await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();
    meanwhile(&server, &cookie, offer).await;
    owner.delete(&format!("/api/transfers/{offer}")).await;
    let mut lines = vec![server.next_line()];
    while !lines.last().unwrap().ends_with("so bumblebee stops") {
        lines.push(server.next_line());
    }
    assert!(server.wait().success());
    lines
}

const NOT_ALL: &str =
    "tablet did not get all of film. To send it, run bumblebee send again and download it there";

/// Reads the first `length` bytes or a little less. Then the Wi-Fi is gone.
fn break_download(server: &Server, cookie: &str, id: &str, length: usize) {
    let mut stream = begin_download(server, cookie, id);
    stream.read_exact(&mut vec![0; length - 700]).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn send_says_who_did_not_get_all_of_a_file() {
    // The first breaks in the middle, the others in the last piece that is sent at once.
    for (size, arrived) in [
        (30_000_000, 100_000),
        (3_000_000, 2_600_000),
        (500_000, 300_000),
    ] {
        let lines = end_of_send(size, async |server, cookie, offer| {
            break_download(server, cookie, offer, arrived);
        })
        .await;
        assert!(lines.contains(&NOT_ALL.to_string()), "{size}: {lines:?}");
        let last = "Nothing is offered any more, so bumblebee stops";
        assert_eq!(lines.last().unwrap(), last);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_that_went_on_or_was_there_already_is_complete() {
    for (size, arrived) in [
        (30_000_000, 100_000),
        (3_000_000, 2_600_000),
        (500_000, 300_000),
    ] {
        let lines = end_of_send(size, async |server, cookie, offer| {
            break_download(server, cookie, offer, arrived);
            // The browser goes on from what it has, and asks for all of it once more later.
            let rest = reqwest::Client::new()
                .get(format!("{}/api/transfers/{offer}/files/0", server.url))
                .header("cookie", cookie)
                .header("range", format!("bytes={arrived}-"))
                .send()
                .await
                .unwrap();
            assert_eq!(rest.status(), 206);
            assert_eq!(rest.bytes().await.unwrap().len(), size - arrived);
            while server.next_line() != "tablet downloaded film" {}
            drop(begin_download(server, cookie, offer));
        })
        .await;
        assert!(!lines.contains(&NOT_ALL.to_string()), "{size}: {lines:?}");
    }
}

async fn remove_tablet(server: &Server) {
    let owner = server.owner().await;
    let devices = owner.state().await["devices"].clone();
    let mut devices = devices.as_array().unwrap().iter();
    let tablet = devices.find(|d| d["name"] == "tablet").unwrap();
    let path = format!("/api/devices/{}", tablet["id"].as_str().unwrap());
    assert_eq!(owner.delete(&path).await.status(), 204);
}

#[tokio::test(flavor = "multi_thread")]
async fn send_does_not_name_a_removed_device() {
    let size = 30_000_000;
    for all_arrives in [true, false] {
        let lines = end_of_send(size, async |server, cookie, offer| {
            let mut stream = begin_download(server, cookie, offer);
            stream.read_exact(&mut vec![0; 3_000_000]).unwrap();
            remove_tablet(server).await;
            // What is under way when the device is removed still arrives.
            stream.read_exact(&mut vec![0; 10_000_000]).unwrap();
            if all_arrives {
                assert!(stream.read_to_end(&mut Vec::new()).unwrap() > 16_000_000);
            }
        })
        .await;
        assert!(!lines.contains(&NOT_ALL.to_string()), "{lines:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn send_does_not_name_a_device_that_another_bumblebee_removed() {
    let (config, dir, source) = (folder(), folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; 30_000_000]).unwrap();
    let (film, save) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::launch(&["send", film, "--dir", save], |command| {
        command.env("BUMBLEBEE_CONFIG_DIR", config.path());
    });
    let other = Server::start_on(config.path(), folder().path(), &[]);
    let (tablet, cookie) = tablet(&server).await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();
    break_download(&server, &cookie, offer, 100_000);
    remove_tablet(&other).await;
    let owner = server.owner().await;
    owner.delete(&format!("/api/transfers/{offer}")).await;
    loop {
        let line = server.next_line();
        assert_ne!(line, NOT_ALL);
        if line.ends_with("so bumblebee stops") {
            break;
        }
    }
    assert!(server.wait().success());
}

#[tokio::test(flavor = "multi_thread")]
async fn send_does_not_say_all_is_finished_when_it_cannot_know() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, vec![1; 30_000_000]).unwrap();
    let (film, save) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::run(&["send", film, "--dir", save]);
    let (tablet, cookie) = tablet(&server).await;
    let owner = server.owner().await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let offer = offer.as_str().unwrap();
    let photos: [(&str, &[u8]); 2] = [("a", b"1"), ("b", b"2")];
    let begun = tablet.begin(computer(), &photos).await;
    let upload = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(tablet.send_chunk(upload, 0, 0, b"1").await.status(), 204);
    let mut downloading = begin_download(&server, &cookie, offer);
    owner.delete(&format!("/api/transfers/{offer}")).await;
    while !server
        .next_line()
        .starts_with("Nothing is offered any more. ")
    {}

    // Now the list of transfers can't be read, as on a drive that is gone.
    let list = rusqlite::Connection::open(dir.path().join(".bumblebee/state.db")).unwrap();
    list.execute_batch("PRAGMA foreign_keys = OFF; DROP TABLE transfers;")
        .unwrap();
    downloading.read_to_end(&mut Vec::new()).unwrap();
    drop(downloading);
    assert_eq!(server.next_line(), "tablet downloaded film");
    assert_eq!(
        server.next_line(),
        "The save folder can't be read, so some files that were sent to this computer may not be complete"
    );
    let last = "Nothing is offered any more, so bumblebee stops";
    assert_eq!(server.next_line(), last);
    assert!(server.wait().success());
}

#[tokio::test]
async fn an_upload_that_nobody_continues_does_not_keep_send_open() {
    let (dir, source) = (folder(), folder());
    let mut before = Server::start(dir.path());
    let tablet = before.device("tablet").await;
    let photos: [(&str, &[u8]); 2] = [("a", b"1"), ("b", b"2")];
    let begun = tablet.begin(computer(), &photos).await;
    let upload = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(tablet.send_chunk(upload, 0, 0, b"1").await.status(), 204);
    before.kill();

    let film = source.path().join("film");
    fs::write(&film, b"film").unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::run(&["send", film, "--dir", dir]);
    let tablet = tablet.moved_to(&server);
    let owner = server.owner().await;
    // Its page is open and asks for news.
    let transfers = tablet.state().await["transfers"].clone();
    let offer = transfers.as_array().unwrap().iter();
    let offer = offer
        .map(|t| t["id"].as_str().unwrap())
        .find(|id| *id != upload);
    owner
        .delete(&format!("/api/transfers/{}", offer.unwrap()))
        .await;
    while !server.next_line().starts_with("film was removed") {}
    assert_eq!(
        server.next_line(),
        "Nothing is offered any more, so bumblebee stops"
    );
    assert!(server.wait().success());
}

/// Takes a minute: that is how long it waits for an upload that stands still.
#[tokio::test]
async fn it_says_which_upload_is_not_complete_when_it_stops() {
    let (dir, source) = (folder(), folder());
    let film = source.path().join("film");
    fs::write(&film, b"film").unwrap();
    let (film, dir) = (film.to_str().unwrap(), dir.path().to_str().unwrap());
    let mut server = Server::run(&["send", film, "--dir", dir]);
    let tablet = server.device("tablet").await;
    let owner = server.owner().await;
    let offer = tablet.state().await["transfers"][0]["id"].clone();
    let song = data(2 * CHUNK_SIZE as usize);
    let begun = tablet.begin(computer(), &[("song", &song)]).await;
    let upload = begun["transfer"]["id"].as_str().unwrap();
    assert_eq!(tablet.send_chunk(upload, 0, 0, &song).await.status(), 204);
    let offer = offer.as_str().unwrap();
    owner.delete(&format!("/api/transfers/{offer}")).await;
    while !server
        .next_line()
        .starts_with("Nothing is offered any more. bumblebee stops when")
    {}

    tokio::time::sleep(Duration::from_secs(58)).await;
    assert_eq!(
        server.next_line(),
        "song from tablet is not complete, 50% is here. To go on, start bumblebee with the same folder again and open its page on tablet"
    );
    assert_eq!(
        server.next_line(),
        "Nothing is offered any more, so bumblebee stops"
    );
    assert!(server.wait().success());
}

#[test]
fn with_tls_it_says_that_the_browser_will_warn() {
    let dir = folder();
    let path = dir.path().to_str().unwrap();
    let shown = Server::run(&["serve", "--tls", "--dir", path])
        .output
        .join("\n");
    assert!(shown.contains("Your browser will warn"), "{shown}");
    let shown = Server::start(dir.path()).output.join("\n");
    assert!(!shown.contains("will warn"), "{shown}");
}

/// Runs it in a pseudo-terminal, types `typed`, calls `meanwhile` with what it shows once it runs, and
/// presses Ctrl-C when `last` is there.
#[cfg(target_os = "linux")]
fn in_a_terminal(
    config: &std::path::Path,
    typed: &str,
    last: &str,
    meanwhile: impl FnOnce(&str),
) -> String {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};

    let program = env!("CARGO_BIN_EXE_bumblebee");
    let line = format!("timeout --foreground 20 {program} serve --port 0 --no-discovery");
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
    let mut meanwhile = Some(meanwhile);
    let mut stopped = false;
    while screen.read(&mut byte).unwrap() == 1 {
        shown.push(byte[0]);
        if byte[0] != b'\n' || stopped {
            continue;
        }
        let text = String::from_utf8_lossy(&shown);
        if text.contains("Files are saved in:")
            && let Some(meanwhile) = meanwhile.take()
        {
            meanwhile(&text);
        }
        if meanwhile.is_none() && text.contains(last) {
            stopped = true;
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
    let typed = format!("{}\n", chosen.display());
    let first = in_a_terminal(config.path(), &typed, "Files are saved in:", |_| {});
    assert!(
        first.contains("Where should received files be saved?"),
        "{first}"
    );
    assert!(chosen.join(".bumblebee").is_dir());
    let second = in_a_terminal(config.path(), "", "Files are saved in:", |_| {});
    assert!(!second.contains("Where should"), "{second}");
    let saved = format!("saved in: {}  (change with --dir)", chosen.display());
    assert!(second.contains(&saved), "{second}");
}

#[cfg(target_os = "linux")]
#[test]
fn a_terminal_shows_the_new_pin_and_code_last() {
    let (dir, config) = (folder(), folder());
    let folder = dir.path().to_str().unwrap();
    fs::write(config.path().join("save-folder"), folder).unwrap();
    let shown = in_a_terminal(config.path(), "", "PIN: honey", |start| {
        assert!(
            start.contains("Scan this with your phone's camera"),
            "{start}"
        );
        let link = start.split_once("On this computer: ").unwrap().1;
        let link = link.split_whitespace().next().unwrap();
        let (url, token) = link.split_once("/#owner=").unwrap();
        let change = async {
            let http = reqwest::Client::builder()
                .cookie_store(true)
                .build()
                .unwrap();
            let pairing = json!({"name": "desk", "owner": token});
            for request in [
                http.post(format!("{url}/api/pair")).json(&pairing),
                http.put(format!("{url}/api/settings"))
                    .json(&json!({"pin": "honey"})),
            ] {
                assert!(request.send().await.unwrap().status().is_success());
            }
        };
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(change);
    });
    let (before, after) = shown.split_once("The PIN was changed").unwrap();
    assert!(
        before.contains("PIN: ") && !before.contains("honey"),
        "{shown}"
    );
    assert!(
        after.contains("Scan this with your phone's camera"),
        "{shown}"
    );
    assert!(after.contains("▀"), "{shown}");
}

#[test]
fn introduce_shows_addresses_that_can_be_opened() {
    let shown = Server::run(&["introduce"]).output.join("\n");
    assert!(!shown.contains("0.0.0.0"), "{shown}");
    assert!(shown.contains("http://127.0.0.1:"), "{shown}");
    // The others can be networks inside this computer, such as Docker's.
    let addresses = bumblebee_server::network::local_addresses();
    let named = |address: &&std::net::Ipv4Addr| shown.contains(&format!("http://{address}:"));
    let named: Vec<_> = addresses.iter().filter(named).collect();
    assert_eq!(named, addresses.iter().take(1).collect::<Vec<_>>());
    assert!(shown.contains("public address with https"), "{shown}");
    let shown = Server::run(&["introduce", "--bind", "127.0.0.1"])
        .output
        .join("\n");
    assert!(!shown.contains("On another device"), "{shown}");
    assert!(!shown.contains("in your own network"), "{shown}");
    assert!(shown.contains("only on this computer"), "{shown}");
}
