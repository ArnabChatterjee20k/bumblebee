#[cfg(unix)]
use std::fs;
use std::path::Path;

use bumblebee_core::{Computer, Error, Store, secret};

fn open(folder: &Path) -> Computer {
    Computer::open(folder).unwrap()
}

/// What a version that kept them in the save folder left there.
fn old_folder(id: &str, pin: &str) -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    drop(Store::open(dir.path()).unwrap());
    let db = rusqlite::Connection::open(dir.path().join(".bumblebee/state.db")).unwrap();
    let session = secret::hash(&format!("session of {id}"));
    db.execute_batch(&format!(
        "INSERT INTO settings VALUES ('pin', '{pin}'), ('server-id', 'server of {id}');
         INSERT INTO devices VALUES ('{id}', 'my {id}', 1, '{session}');"
    ))
    .unwrap();
    drop(db);
    let store = Store::open(dir.path()).unwrap();
    (dir, store)
}

#[test]
fn a_removed_device_is_out_and_can_be_told_from_an_unknown_one() {
    let dir = tempfile::tempdir().unwrap();
    // Two programs on one computer.
    let (one, other) = (open(dir.path()), open(dir.path()));
    let (device, session) = one.add_device("  Pixel\n ", false, false).unwrap();
    assert_eq!(
        other.device_by_session(&session).unwrap().unwrap().name,
        "Pixel"
    );
    one.remove_device(&device.id).unwrap();
    assert!(other.device_by_session(&session).unwrap().is_none());
    assert!(matches!(
        other.remove_device(&device.id),
        Err(Error::NotFound)
    ));
    let ids = [device.id.clone(), "never seen".into()].into();
    assert_eq!(other.removed(ids).unwrap(), [device.id]);
}

#[test]
fn renames_a_device() {
    let dir = tempfile::tempdir().unwrap();
    let computer = open(dir.path());
    let (device, _) = computer.add_device("phone", false, false).unwrap();
    let rename = |name| computer.rename_device(&device.id, name).unwrap();
    assert_eq!(rename(" my\n phone "), "my phone");
    assert_eq!(computer.devices().unwrap()[0].name, "my phone");
    assert_eq!(rename(" "), "Unnamed device");
}

#[test]
fn takes_over_what_earlier_versions_kept_in_the_save_folders() {
    let dir = tempfile::tempdir().unwrap();
    let (_first_dir, first) = old_folder("phone", "111111");
    let (_second_dir, second) = old_folder("tablet", "222222");
    let computer = open(dir.path());
    computer.take_over(&first).unwrap();
    computer.take_over(&second).unwrap();
    assert_eq!(computer.setting("pin").unwrap().unwrap(), "111111");
    let owner = |id: &str| {
        let session = format!("session of {id}");
        computer.device_by_session(&session).unwrap().unwrap().owner
    };
    assert!(owner("phone"));
    assert!(!owner("tablet"), "only the first folder says who is owner");
    assert_eq!(
        second.earlier_server_id().unwrap().unwrap(),
        "server of tablet"
    );

    computer.set_setting("pin", "333333").unwrap();
    computer.remove_device("phone").unwrap();
    computer.take_over(&first).unwrap();
    assert_eq!(computer.setting("pin").unwrap().unwrap(), "333333");
    assert_eq!(computer.devices().unwrap().len(), 1, "it stays removed");
}

#[test]
fn two_that_start_together_agree() {
    let dir = tempfile::tempdir().unwrap();
    let pins: Vec<String> = std::thread::scope(|scope| {
        let start = |i: usize| {
            let folder = dir.path();
            scope.spawn(move || open(folder).setting_or("pin", &i.to_string()).unwrap())
        };
        let started: Vec<_> = (0..8).map(start).collect();
        started.into_iter().map(|t| t.join().unwrap()).collect()
    });
    assert!(pins.iter().all(|pin| *pin == pins[0]), "{pins:?}");
}

#[cfg(unix)]
#[test]
fn only_its_user_can_read_it() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let _computer = open(dir.path());
    let mode = fs::metadata(dir.path().join("computer.db"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn devices_from_before_count_as_having_entered_the_pin() {
    let dir = tempfile::tempdir().unwrap();
    let db = rusqlite::Connection::open(dir.path().join("computer.db")).unwrap();
    db.execute_batch(&format!(
        "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE devices (
             id TEXT PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL,
             session TEXT NOT NULL UNIQUE);
         CREATE TABLE removed (id TEXT PRIMARY KEY);
         INSERT INTO devices VALUES ('1', 'phone', 0, '{}');
         PRAGMA user_version = 1;",
        secret::hash("session")
    ))
    .unwrap();
    drop(db);
    let device = open(dir.path()).device_by_session("session").unwrap();
    assert!(!device.unwrap().without_pin);
}
