//! What happens to files when something goes wrong.

use std::fs;
use std::path::Path;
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
#[cfg_attr(windows, allow(dead_code))]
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

#[test]
fn a_list_may_not_claim_more_than_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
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
    let store = Store::open(&drive).unwrap();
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

#[test]
fn removing_during_an_upload_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let incoming = dir.path().join(".bumblebee/incoming");
    let content = vec![1; 100_000];
    for round in 0..200 {
        let (device, _) = store.add_device("phone", false).unwrap();
        let files: Vec<_> = (0..200).map(|i| meta(format!("f{i}"), 100_000)).collect();
        let id = store
            .begin(&device.id, &Recipient::Everyone, &files)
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
                _ => store.remove_device(&device.id).unwrap(),
            }
        });
        assert!(names(&incoming).is_empty(), "round {round}");
        assert!(store.transfers().unwrap().is_empty());
    }
}

#[test]
fn starting_clears_data_that_belongs_to_no_transfer() {
    let dir = tempfile::tempdir().unwrap();
    drop(Store::open(dir.path()).unwrap());
    let left = dir.path().join(".bumblebee/incoming/left");
    fs::create_dir(&left).unwrap();
    fs::write(left.join("0"), "data").unwrap();
    Store::open(dir.path()).unwrap();
    assert!(!left.exists());
}

#[test]
fn beginning_twice_at_once_gives_one_transfer() {
    let files: Vec<_> = (0..500).map(|i| meta(format!("trip/{i}"), 5)).collect();
    for _ in 0..50 {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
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
fn many_files_with_one_name_are_saved_quickly() {
    let time = |name: fn(u32) -> String| {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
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
