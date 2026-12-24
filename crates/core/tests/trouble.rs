//! What happens to files when something goes wrong: killed, removed, full, in the way.

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use bumblebee_core::{Error, FileMeta, Recipient, Store, Transfer, chunk};

fn meta(path: impl Into<String>, size: u64) -> FileMeta {
    FileMeta {
        path: path.into(),
        size,
        modified: 1_700_000_000_000,
    }
}

/// Sends the first chunk of each file in one request.
fn send(store: &Store, id: &str, files: &[(u32, &[u8])]) -> Result<(), Error> {
    let mut body = Vec::new();
    for (file, data) in files {
        chunk::encode(*file, 0, data, &mut body);
    }
    store.receive(id, &chunk::decode(&body)?)
}

fn begin(store: &Store, files: &[FileMeta]) -> Transfer {
    store.begin("phone", &Recipient::Computer, files).unwrap()
}

/// Opens it again as soon as it is free: the process of another test, while it starts, still holds
/// everything this one had open.
fn open(dir: &Path) -> Store {
    let give_up = Instant::now() + Duration::from_secs(10);
    loop {
        match Store::open(dir) {
            Err(Error::AlreadyRunning(_)) if Instant::now() < give_up => std::thread::yield_now(),
            opened => return opened.unwrap(),
        }
    }
}

/// Everything in a folder except what belongs to bumblebee.
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name != ".bumblebee")
        .collect();
    names.sort();
    names
}

const TRIP: u32 = 400;

fn save_trip(dir: &Path) {
    let store = open(dir);
    let files: Vec<_> = (0..TRIP)
        .map(|i| meta(format!("trip/{i}.txt"), 50))
        .collect();
    let id = begin(&store, &files).id;
    let frames: Vec<_> = (0..TRIP).map(|i| (i, &[7; 50][..])).collect();
    send(&store, &id, &frames).unwrap();
}

/// Not a test of its own: the process that the next test kills.
#[test]
fn saves_until_killed() {
    if let Ok(dir) = std::env::var("KILLED_WHILE_SAVING") {
        save_trip(Path::new(&dir));
    }
}

#[test]
fn being_killed_while_saving_leaves_no_empty_or_second_file() {
    let mut interrupted = 0;
    for round in 0..200 {
        let dir = tempfile::tempdir().unwrap();
        let trip = dir.path().join("trip");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["saves_until_killed", "--exact"])
            .env("KILLED_WHILE_SAVING", dir.path())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let some = 1 + round * 37 % (TRIP - 50);
        while child.try_wait().unwrap().is_none() && !trip.join(format!("{some}.txt")).exists() {
            std::hint::spin_loop();
        }
        child.kill().unwrap();
        child.wait().unwrap();
        if names(&trip).len() == TRIP as usize {
            // Perhaps it was done, and then sending again rightly gives a second folder.
            continue;
        }
        interrupted += 1;

        save_trip(dir.path());
        assert_eq!(names(dir.path()), ["trip"], "round {round}");
        assert_eq!(names(&trip).len(), TRIP as usize, "round {round}");
        for i in 0..TRIP {
            let content = fs::read(trip.join(format!("{i}.txt"))).unwrap();
            assert_eq!(content, [7; 50], "round {round}, file {i}");
        }
        if interrupted == 25 {
            return;
        }
    }
    panic!("only {interrupted} runs were stopped halfway");
}

#[test]
fn a_file_that_cannot_be_saved_does_not_block_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let files = [
        meta("d/x", 1),
        meta("d/x/y", 1),
        meta("d/z", 1),
        meta("d/empty", 0),
    ];
    let id = begin(&store, &files).id;
    for file in 0..3 {
        send(&store, &id, &[(file, b"a")]).unwrap();
    }
    let transfer = store.transfer(&id).unwrap();
    assert!(transfer.complete);
    assert_eq!(transfer.problems, 1);
    assert!(store.missing(&id).unwrap().is_empty());
    let problems: Vec<_> = store.files(&id).unwrap();
    assert!(problems.iter().all(|f| f.complete == f.problem.is_none()));
    assert!(problems[1].problem.as_ref().unwrap().contains("folder"));
    assert_eq!(names(&dir.path().join("d")), ["empty", "x", "z"]);

    // Sending again goes on with the same transfer.
    assert_eq!(begin(&store, &files).id, id);
}

#[test]
fn a_list_may_not_claim_more_than_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let largest = 1 << 43;
    let too_much = [
        vec![meta("a", largest), meta("b", 1)],
        vec![meta("a", largest + 1)],
        vec![meta("a", u64::MAX), meta("b", u64::MAX)],
    ];
    for files in too_much {
        let refused = store.begin("phone", &Recipient::Everyone, &files);
        assert!(matches!(refused, Err(Error::Invalid(_))));
    }
    assert!(store.transfers().unwrap().is_empty());
    assert!(names(&dir.path().join(".bumblebee/incoming")).is_empty());
    begin(&store, &[meta("a", largest)]);
}

// Windows does not let a folder that is in use be moved.
#[cfg(unix)]
#[test]
fn a_save_folder_that_went_away_is_named() {
    let dir = tempfile::tempdir().unwrap();
    let drive = dir.path().join("My drive");
    let store = open(&drive);
    let id = begin(&store, &[meta("a", 1)]).id;
    fs::rename(&drive, dir.path().join("elsewhere")).unwrap();
    for error in [
        send(&store, &id, &[(0, b"a")]).unwrap_err(),
        store
            .begin("phone", &Recipient::Computer, &[meta("b", 1)])
            .unwrap_err(),
    ] {
        assert!(error.to_string().contains("My drive"), "{error:?}");
    }
    assert!(!drive.exists(), "it must not be made again on another disk");

    fs::rename(dir.path().join("elsewhere"), &drive).unwrap();
    send(&store, &id, &[(0, b"a")]).unwrap();
    assert_eq!(fs::read(drive.join("a")).unwrap(), b"a");
}

/// Unlike moving it back, this makes other files of it, as a drive has when it is plugged in again.
#[cfg(unix)]
fn plug_in_again(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        match entry.file_type().unwrap().is_dir() {
            true => plug_in_again(&entry.path(), &to.join(entry.file_name())),
            false => drop(fs::copy(entry.path(), to.join(entry.file_name())).unwrap()),
        }
    }
}

#[cfg(unix)]
#[test]
fn a_drive_that_was_plugged_in_again_is_used_as_it_is_now() {
    let dir = tempfile::tempdir().unwrap();
    let (drive, out) = (dir.path().join("My drive"), dir.path().join("elsewhere"));
    fs::write(dir.path().join("letter"), "dear").unwrap();
    let store = open(&drive);
    let id = begin(&store, &[meta("a", 1), meta("b", 1)]).id;
    let (offer, _) = store.offer(&[dir.path().join("letter")]).unwrap();
    send(&store, &id, &[(0, b"a")]).unwrap();
    // Nothing happens as long as it is the same one.
    store.reopen_if_replaced().unwrap();
    for _ in 0..2 {
        fs::rename(&drive, &out).unwrap();
        store.reopen_if_replaced().unwrap();
        assert!(!drive.exists());
        plug_in_again(&out, &drive);
        fs::remove_dir_all(&out).unwrap();
        store.reopen_if_replaced().unwrap();
        assert!(matches!(Store::open(&drive), Err(Error::AlreadyRunning(_))));
        // What was written last is still there, and so is what this run offers.
        assert_eq!(store.missing(&id).unwrap(), [(1, vec![0])]);
        assert_eq!(store.transfer(&offer.id).unwrap().files, 1);
    }
    send(&store, &id, &[(1, b"b")]).unwrap();
    assert_eq!(names(&drive), ["a", "b"]);
    drop(store);
    assert!(open(&drive).transfer(&id).unwrap().complete);
}

#[test]
fn removing_during_an_upload_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let incoming = dir.path().join(".bumblebee/incoming");
    let content = vec![1; 100_000];
    for round in 0..200 {
        let files: Vec<_> = (0..200).map(|i| meta(format!("f{i}"), 100_000)).collect();
        let id = store
            .begin("phone", &Recipient::Everyone, &files)
            .unwrap()
            .id;
        std::thread::scope(|scope| {
            for thread in 0..4 {
                let (store, id, content) = (&store, &id, &content);
                scope.spawn(move || {
                    (thread..200)
                        .step_by(4)
                        .take_while(|file| send(store, id, &[(*file, content)]).is_ok())
                        .count()
                });
            }
            std::thread::sleep(Duration::from_millis(5));
            match round % 2 {
                0 => store.remove_transfer(&id).unwrap(),
                _ => store.forget_device("phone").unwrap(),
            }
        });
        assert!(names(&incoming).is_empty(), "round {round}");
        assert!(store.transfers().unwrap().is_empty());
    }
}

#[test]
fn starting_clears_data_that_belongs_to_no_transfer() {
    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()));
    let left = dir.path().join(".bumblebee/incoming/left");
    fs::create_dir(&left).unwrap();
    fs::write(left.join("0"), "data").unwrap();
    open(dir.path());
    assert!(!left.exists());
}

#[test]
fn beginning_twice_at_once_gives_one_transfer() {
    let files: Vec<_> = (0..500).map(|i| meta(format!("trip/{i}"), 5)).collect();
    for _ in 0..50 {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        std::thread::scope(|scope| {
            for _ in 0..2 {
                scope.spawn(|| begin(&store, &files));
            }
        });
        assert_eq!(store.transfers().unwrap().len(), 1);
        assert!(names(dir.path()).len() <= 1);
    }
}

#[test]
fn cancelling_before_anything_was_saved_leaves_no_folder() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let files = [meta("trip/a", 1), meta("trip/b", 1)];
    let id = begin(&store, &files).id;
    store.remove_transfer(&id).unwrap();
    assert!(names(dir.path()).is_empty());

    // With something in it, it stays.
    let id = begin(&store, &files).id;
    send(&store, &id, &[(0, b"a")]).unwrap();
    store.remove_transfer(&id).unwrap();
    assert_eq!(names(&dir.path().join("trip")), ["a"]);
}

#[test]
fn many_files_with_one_name_are_saved_quickly() {
    let time = |name: fn(u32) -> String| {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let files: Vec<_> = (0..10_000).map(|i| meta(name(i), 0)).collect();
        let started = Instant::now();
        begin(&store, &files);
        assert_eq!(names(dir.path()).len(), files.len());
        started.elapsed()
    };
    let different = time(|i| format!("{i}.txt"));
    let same = time(|_| "a.txt".into());
    assert!(
        same < different * 4 + Duration::from_secs(1),
        "same name: {same:?}, different names: {different:?}"
    );
}

#[test]
fn data_that_did_not_reach_the_disk_is_asked_for_again() {
    let dir = tempfile::tempdir().unwrap();
    let files = [meta("a", 2 * chunk::CHUNK_SIZE)];
    let id = {
        let store = open(dir.path());
        let id = begin(&store, &files).id;
        send(&store, &id, &[(0, &vec![1; chunk::CHUNK_SIZE as usize])]).unwrap();
        assert_eq!(store.missing(&id).unwrap(), [(0, vec![1])]);
        id
    };
    fs::remove_file(dir.path().join(format!(".bumblebee/incoming/{id}/0"))).unwrap();
    let store = open(dir.path());
    assert_eq!(begin(&store, &files).received, 0);
    assert_eq!(store.missing(&id).unwrap(), [(0, vec![0, 1])]);
}

/// The tables as the first version made them.
const FIRST_VERSION: &str = "
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL,
        session TEXT NOT NULL UNIQUE);
    CREATE TABLE transfers (id TEXT PRIMARY KEY, sender TEXT, recipient TEXT NOT NULL,
        label TEXT NOT NULL, fingerprint TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX transfers_fingerprint ON transfers (fingerprint);
    CREATE TABLE files (transfer TEXT NOT NULL REFERENCES transfers (id) ON DELETE CASCADE,
        idx INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
        modified INTEGER NOT NULL, received BLOB NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0, destination TEXT NOT NULL,
        reserved TEXT, complete INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (transfer, idx)) WITHOUT ROWID;
    INSERT INTO transfers VALUES ('t', 'phone', '@computer', 'trip', 'f', 1),
        ('r', 'phone', '@everyone', 'b', 'g', 1);";

#[test]
fn goes_on_with_a_transfer_of_the_first_version() {
    let dir = tempfile::tempdir().unwrap();
    let state = dir.path().join(".bumblebee");
    // The folder got a number. Of four files one was saved, one has its name but not its
    // data, one arrived halfway and one not at all.
    let trip = dir.path().join("trip (1)");
    fs::create_dir_all(&trip).unwrap();
    fs::create_dir_all(state.join("incoming/t")).unwrap();
    fs::create_dir_all(state.join("incoming/r")).unwrap();
    fs::write(trip.join("saved"), "s").unwrap();
    fs::write(trip.join("named"), "").unwrap();
    fs::write(state.join("incoming/t/1"), "n").unwrap();
    fs::write(
        state.join("incoming/t/2"),
        vec![2; chunk::CHUNK_SIZE as usize],
    )
    .unwrap();
    fs::write(state.join("incoming/r/0"), "b").unwrap();
    {
        let db = rusqlite::Connection::open(state.join("state.db")).unwrap();
        db.execute_batch(FIRST_VERSION).unwrap();
        let large = chunk::CHUNK_SIZE + 1;
        for (index, path, size, received, received_bytes, named, complete) in [
            (0, "trip/saved", 1, 1, 1, true, true),
            (1, "trip/named", 1, 1, 1, true, false),
            (
                2,
                "trip/deep/half",
                large,
                1,
                chunk::CHUNK_SIZE,
                false,
                false,
            ),
            (3, "trip/none", 1, 0, 0, false, false),
        ] {
            let place = trip.join(&path[5..]).to_str().unwrap().to_string();
            db.execute(
                "INSERT INTO files VALUES ('t', ?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    index,
                    path,
                    size,
                    [received as u8],
                    received_bytes,
                    place,
                    named.then_some(&place),
                    complete
                ],
            )
            .unwrap();
        }
        let part = state.join("incoming/r/0").to_str().unwrap().to_string();
        db.execute(
            "INSERT INTO files VALUES ('r', 0, 'b', 1, 0, x'01', 1, ?1, NULL, 1)",
            [part],
        )
        .unwrap();
    }

    for _ in 0..2 {
        let store = open(dir.path());
        assert_eq!(fs::read(trip.join("named")).unwrap(), b"n");
        assert_eq!(store.missing("t").unwrap(), [(2, vec![1]), (3, vec![0])]);
        let relayed = &store.downloads("r", None).unwrap()[0].location;
        assert_eq!(fs::read(relayed).unwrap(), b"b");
    }
    let store = open(dir.path());
    let mut body = Vec::new();
    chunk::encode(2, 1, b"e", &mut body);
    chunk::encode(3, 0, b"x", &mut body);
    store.receive("t", &chunk::decode(&body).unwrap()).unwrap();
    assert!(store.transfer("t").unwrap().complete);
    assert_eq!(names(dir.path()), ["trip (1)"]);
    assert_eq!(names(&trip), ["deep", "named", "none", "saved"]);
    assert_eq!(fs::read(trip.join("deep/half")).unwrap().len(), 8388609);
}

#[cfg(unix)]
#[test]
fn names_a_disk_does_not_allow_are_changed() {
    let dir = tempfile::tempdir().unwrap();
    // Makes the store's try fail, as on a drive that was made for Windows.
    fs::create_dir_all(dir.path().join(".bumblebee/any: name?")).unwrap();
    let store = open(dir.path());
    let id = begin(&store, &[meta("12:30/why?.txt", 1)]).id;
    send(&store, &id, &[(0, b"a")]).unwrap();
    assert!(dir.path().join("12_30/why_.txt").exists());
}

#[test]
fn very_many_tiny_files_fit_in_one_request() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    // More than a process may have open.
    let count = 25_000;
    let files: Vec<_> = (0..count).map(|i| meta(format!("tiny/{i}"), 1)).collect();
    let id = begin(&store, &files).id;
    let frames: Vec<_> = (0..count).map(|i| (i, &b"a"[..])).collect();
    send(&store, &id, &frames).unwrap();
    assert!(store.transfer(&id).unwrap().complete);
    assert_eq!(names(&dir.path().join("tiny")).len(), count as usize);
}

#[test]
fn a_transfer_finished_at_the_start_is_not_sent_twice() {
    for tidied in [false, true] {
        finish_at_the_start(tidied);
    }
}

fn finish_at_the_start(tidied: bool) {
    let dir = tempfile::tempdir().unwrap();
    let files = [meta("trip/a", 1)];
    // Everything arrived, and then the power went.
    let id = {
        let store = open(dir.path());
        let id = begin(&store, &files).id;
        fs::write(dir.path().join(format!(".bumblebee/incoming/{id}/0")), "a").unwrap();
        id
    };
    let db = rusqlite::Connection::open(dir.path().join(".bumblebee/state.db")).unwrap();
    db.execute("UPDATE files SET received = x'01', received_bytes = 1", [])
        .unwrap();
    drop(db);

    let store = open(dir.path());
    assert_eq!(fs::read(dir.path().join("trip/a")).unwrap(), b"a");
    if tidied {
        // The sender saw that it is there, so sending the same again is meant that way.
        store.take_off_list(&id, true, false).unwrap();
        assert_ne!(begin(&store, &files).id, id);
        assert!(store.transfer(&id).is_ok(), "the owner still has it");
        return;
    }
    let again = begin(&store, &files);
    assert_eq!((&again.id, again.complete), (&id, true));
    // Now the sender knows, so one more time is meant that way.
    assert_ne!(begin(&store, &files).id, id);
}

/// Not every system can hold all of these dates.
#[test]
fn files_with_any_date_are_saved_at_once_and_at_the_start() {
    let dir = tempfile::tempdir().unwrap();
    let year_30_000 = 884_541_340_800_000;
    let dates = [i64::MIN, -1, 0, 1, year_30_000, 1 << 53, i64::MAX];
    let files: Vec<_> = (0..)
        .zip(dates)
        .map(|(i, modified)| FileMeta {
            modified,
            ..meta(format!("{i}"), 1)
        })
        .collect();
    let store = open(dir.path());
    let id = begin(&store, &files).id;
    let data: Vec<_> = (0..7).map(|i| (i, &b"a"[..])).collect();
    send(&store, &id, &data).unwrap();
    assert!(store.transfer(&id).unwrap().complete);

    // Now everything arrives, and then the power goes.
    let id = begin(&store, &files).id;
    drop(store);
    for i in 0..7 {
        fs::write(
            dir.path().join(format!(".bumblebee/incoming/{id}/{i}")),
            "a",
        )
        .unwrap();
    }
    let db = rusqlite::Connection::open(dir.path().join(".bumblebee/state.db")).unwrap();
    db.execute(
        "UPDATE files SET received = x'01', received_bytes = 1 WHERE NOT complete",
        [],
    )
    .unwrap();
    drop(db);
    let store = open(dir.path());
    assert!(store.transfer(&id).unwrap().complete);
    assert_eq!(names(dir.path()).len(), 14);
}

/// There may be no space left to write anything, and the page must still open to make some.
#[test]
fn starting_again_writes_nothing_to_the_database() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join(".bumblebee/state.db");
    drop(open(dir.path()));
    let before = fs::read(&database).unwrap();
    drop(open(dir.path()));
    assert!(fs::read(&database).unwrap() == before);
}

#[test]
fn what_could_not_be_saved_is_tried_again_and_keeps_its_reason_until_then() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let files = [meta("d/a", 1), meta("d/x/y", 1)];
    fs::create_dir(dir.path().join("d")).unwrap();
    let id = begin(&store, &files).id;
    send(&store, &id, &[(0, b"a")]).unwrap();
    // Something else is where its folder must be.
    let blocked = dir.path().join("d (1)/x");
    fs::write(&blocked, "in the way").unwrap();
    send(&store, &id, &[(1, b"b")]).unwrap();
    assert_eq!(store.retry_problems().unwrap(), 1);
    let transfer = store.transfer(&id).unwrap();
    assert_eq!((transfer.complete, transfer.problems), (true, 1));

    fs::remove_file(&blocked).unwrap();
    assert_eq!(store.retry_problems().unwrap(), 0);
    let transfer = store.transfer(&id).unwrap();
    assert_eq!((transfer.complete, transfer.problems), (true, 0));
    assert!(
        store
            .files(&id)
            .unwrap()
            .iter()
            .all(|f| f.problem.is_none())
    );
    assert_eq!(fs::read(blocked.join("y")).unwrap(), b"b");
    // The sender was told to send it again and does not know that it worked meanwhile.
    assert_eq!(begin(&store, &files).id, id);
    assert_eq!(names(dir.path()), ["d", "d (1)"]);
}
