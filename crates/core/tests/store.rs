use std::fs;
use std::path::Path;

use bumblebee_core::chunk::{self, CHUNK_SIZE};
use bumblebee_core::{Error, FileMeta, Recipient, Store};
use proptest::prelude::*;

fn meta(path: &str, data: &[u8]) -> FileMeta {
    FileMeta {
        path: path.into(),
        size: data.len() as u64,
        modified: 1_700_000_000_000,
    }
}

fn data(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 31 / 7) as u8).collect()
}

fn send(store: &Store, transfer: &str, file: u32, chunk: u32, data: &[u8]) -> Result<(), Error> {
    let start = chunk as usize * CHUNK_SIZE as usize;
    let end = data.len().min(start + CHUNK_SIZE as usize);
    let mut body = Vec::new();
    chunk::encode(file, chunk, &data[start..end], &mut body);
    store.receive(transfer, &chunk::decode(&body)?)
}

fn state_files(dir: &Path) -> usize {
    fs::read_dir(dir.join(".bumblebee/incoming"))
        .unwrap()
        .count()
}

#[test]
fn saves_a_folder_with_its_structure() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let files = [
        ("trip/a.txt", &b"aaa"[..]),
        ("trip/deep/b.txt", b"b"),
        ("trip/empty", b""),
    ];
    let metas: Vec<_> = files.iter().map(|(p, d)| meta(p, d)).collect();
    let transfer = store.begin("phone", &Recipient::Computer, &metas).unwrap();
    assert_eq!(transfer.label, "trip");
    let mut body = Vec::new();
    chunk::encode(0, 0, b"aaa", &mut body);
    chunk::encode(1, 0, b"b", &mut body);
    store
        .receive(&transfer.id, &chunk::decode(&body).unwrap())
        .unwrap();

    assert!(store.transfer(&transfer.id).unwrap().complete);
    for (path, content) in files {
        assert_eq!(fs::read(dir.path().join(path)).unwrap(), content);
    }
    let modified = fs::metadata(dir.path().join("trip/a.txt"))
        .unwrap()
        .modified()
        .unwrap();
    let seconds = modified
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert_eq!(seconds, 1_700_000_000);
    assert_eq!(state_files(dir.path()), 0);
}

#[test]
fn sending_the_same_thing_again_does_not_overwrite() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    for content in [b"one", b"two"] {
        for path in ["a.txt", "f/x.txt"] {
            let t = store
                .begin("phone", &Recipient::Computer, &[meta(path, content)])
                .unwrap();
            send(&store, &t.id, 0, 0, content).unwrap();
        }
    }
    let read = |p: &str| fs::read_to_string(dir.path().join(p)).unwrap();
    assert_eq!([read("a.txt"), read("a (1).txt")], ["one", "two"]);
    assert_eq!([read("f/x.txt"), read("f (1)/x.txt")], ["one", "two"]);
}

#[test]
fn goes_on_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let content = data(CHUNK_SIZE as usize * 2 + 5);
    let files = [meta("big.bin", &content)];
    let first = {
        let store = Store::open(dir.path()).unwrap();
        let t = store.begin("phone", &Recipient::Computer, &files).unwrap();
        send(&store, &t.id, 0, 1, &content).unwrap();
        t.id
    };
    let store = Store::open(dir.path()).unwrap();
    let t = store.begin("phone", &Recipient::Computer, &files).unwrap();
    assert_eq!(t.id, first);
    assert_eq!(t.received, CHUNK_SIZE);
    assert_eq!(store.missing(&t.id).unwrap(), [(0, vec![0, 2])]);
    // A different device sending the same files gets its own transfer.
    let other = store.begin("other", &Recipient::Computer, &files).unwrap();
    assert_ne!(other.id, first);
    send(&store, &t.id, 0, 0, &content).unwrap();
    send(&store, &t.id, 0, 2, &content).unwrap();
    assert_eq!(fs::read(dir.path().join("big.bin")).unwrap(), content);
}

#[test]
fn rejects_damaged_and_misplaced_chunks() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let t = store
        .begin("phone", &Recipient::Computer, &[meta("a", b"abc")])
        .unwrap();
    let mut body = Vec::new();
    chunk::encode(0, 0, b"abc", &mut body);
    *body.last_mut().unwrap() ^= 1;
    let result = store.receive(&t.id, &chunk::decode(&body).unwrap());
    assert!(matches!(result, Err(Error::ChecksumMismatch)));
    for (file, chunk, content) in [(0, 0, &b"ab"[..]), (0, 1, b"abc"), (0, u32::MAX, b"abc")] {
        let mut body = Vec::new();
        chunk::encode(file, chunk, content, &mut body);
        let result = store.receive(&t.id, &chunk::decode(&body).unwrap());
        assert!(matches!(result, Err(Error::Invalid(_))));
    }
    assert!(matches!(
        send(&store, &t.id, 9, 0, b"abc"),
        Err(Error::NotFound)
    ));
    assert_eq!(store.transfer(&t.id).unwrap().received, 0);
    assert!(!dir.path().join("a").exists());
}

#[test]
fn a_file_whose_last_step_failed_can_still_finish() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let files = [meta("f/first", b"1"), meta("f/sub/a", b"abc")];
    let t = store.begin("phone", &Recipient::Computer, &files).unwrap();
    send(&store, &t.id, 0, 0, b"1").unwrap();
    // A file where the sub-folder must go makes the final move fail.
    fs::write(dir.path().join("f/sub"), "in the way").unwrap();
    send(&store, &t.id, 1, 0, b"abc").unwrap();
    assert_eq!(store.transfer(&t.id).unwrap().problems, 1);
    fs::remove_file(dir.path().join("f/sub")).unwrap();
    // Sending the same again is enough, without the data.
    let again = store.begin("phone", &Recipient::Computer, &files).unwrap();
    assert_eq!((again.id, again.problems, again.complete), (t.id, 0, true));
    assert_eq!(fs::read(dir.path().join("f/sub/a")).unwrap(), b"abc");
}

#[test]
fn relayed_files_stay_out_of_the_save_folder_until_removed() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let to = Recipient::Device("tablet".into());
    let t = store
        .begin("phone", &to, &[meta("a", b"abc"), meta("b", b"")])
        .unwrap();
    assert!(store.downloads(&t.id, Some(0)).unwrap().is_empty());
    send(&store, &t.id, 0, 0, b"abc").unwrap();
    let files = store.downloads(&t.id, None).unwrap();
    assert_eq!(fs::read(&files[0].location).unwrap(), b"abc");
    assert_eq!(fs::read(&files[1].location).unwrap(), b"");
    assert!(!dir.path().join("a").exists());
    store.remove_transfer(&t.id).unwrap();
    assert_eq!(state_files(dir.path()), 0);
}

#[test]
fn offers_files_in_place_and_never_deletes_them() {
    let source = tempfile::tempdir().unwrap();
    let folder = source.path().join("album");
    fs::create_dir_all(folder.join("x/.bumblebee")).unwrap();
    fs::write(folder.join("x/1.txt"), "1").unwrap();
    fs::write(folder.join("x/.bumblebee/state.db"), "private").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let id = {
        let store = Store::open(dir.path()).unwrap();
        let (t, skipped) = store.offer(std::slice::from_ref(&folder)).unwrap();
        assert!(t.complete);
        assert_eq!((t.files, t.label.as_str(), skipped.len()), (1, "album", 1));
        assert_eq!(store.files(&t.id).unwrap()[0].path, "album/x/1.txt");
        t.id
    };
    let store = Store::open(dir.path()).unwrap();
    assert!(matches!(store.transfer(&id), Err(Error::NotFound)));
    assert!(folder.join("x/1.txt").exists());
}

#[test]
fn only_one_process_uses_a_folder() {
    let dir = tempfile::tempdir().unwrap();
    let _store = Store::open(dir.path()).unwrap();
    assert!(matches!(
        Store::open(dir.path()),
        Err(Error::AlreadyRunning(_))
    ));
}

#[test]
fn forgetting_a_device_removes_only_its_transfers() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let to_phone = Recipient::Device("phone".into());
    for (sender, recipient) in [
        ("phone", &Recipient::Everyone),
        ("tablet", &to_phone),
        ("tablet", &Recipient::Computer),
    ] {
        store
            .begin(sender, recipient, &[meta("a", b"abc")])
            .unwrap();
    }
    let mut ids: Vec<_> = store.device_ids().unwrap().into_iter().collect();
    ids.sort();
    assert_eq!(ids, ["phone", "tablet"]);
    store.forget_device("phone").unwrap();
    let left = store.transfers().unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].recipient, Recipient::Computer);
    assert_eq!(state_files(dir.path()), 1);
}

#[test]
fn parallel_senders_do_not_lose_chunks() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let content = data(CHUNK_SIZE as usize * 6 + 1);
    let t = store
        .begin("phone", &Recipient::Computer, &[meta("big", &content)])
        .unwrap();
    std::thread::scope(|scope| {
        // Every chunk is sent by two threads at once.
        for thread in 0..4u32 {
            let (store, content, id) = (&store, &content, &t.id);
            scope.spawn(move || {
                for chunk in (0..7).filter(|c| c % 2 == thread % 2) {
                    send(store, id, 0, chunk, content).unwrap();
                }
            });
        }
    });
    assert!(store.transfer(&t.id).unwrap().complete);
    assert_eq!(fs::read(dir.path().join("big")).unwrap(), content);
    assert!(!dir.path().join("big (1)").exists());
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(12))]

    /// Any order, any repeats, any restarts: the file comes out the same.
    #[test]
    fn chunks_in_any_order_with_restarts(
        extra in 0usize..3000,
        order in Just((0..4u32).collect::<Vec<_>>()).prop_shuffle(),
        again in proptest::collection::vec(0..4u32, 0..3),
        restart_at in 0usize..7,
    ) {
        let content = data(3 * CHUNK_SIZE as usize + extra);
        let dir = tempfile::tempdir().unwrap();
        let files = [meta("dir/file", &content)];
        let mut store = Store::open(dir.path()).unwrap();
        let id = store.begin("p", &Recipient::Computer, &files).unwrap().id;
        let steps = again.iter().chain(&order)
            .filter(|c| chunk::len(content.len() as u64, **c).is_some());
        for (step, chunk) in steps.enumerate() {
            if step == restart_at {
                drop(store);
                store = Store::open(dir.path()).unwrap();
            }
            send(&store, &id, 0, *chunk, &content).unwrap();
        }
        prop_assert!(store.transfer(&id).unwrap().complete);
        prop_assert!(fs::read(dir.path().join("dir/file")).unwrap() == content);
    }
}

#[test]
fn a_saved_file_is_read_back_from_the_name_it_was_given() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a.txt"), "private").unwrap();
    let store = Store::open(dir.path()).unwrap();
    let transfer = store
        .begin("phone", &Recipient::Computer, &[meta("a.txt", b"sent")])
        .unwrap();
    send(&store, &transfer.id, 0, 0, b"sent").unwrap();
    let files = store.downloads(&transfer.id, None).unwrap();
    assert_eq!(fs::read(&files[0].location).unwrap(), b"sent");
}

#[test]
fn says_under_which_name_files_were_saved() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let save = |recipient: &Recipient, paths: &[&str]| {
        let files: Vec<_> = paths.iter().map(|path| meta(path, b"")).collect();
        let transfer = store.begin("phone", recipient, &files).unwrap();
        let files = store.files(&transfer.id).unwrap();
        let names: Vec<_> = files.into_iter().map(|file| file.saved_as).collect();
        (transfer.saved_as, names)
    };
    let to = Recipient::Computer;
    let name = |name: &str| Some(name.to_string());
    assert_eq!(save(&to, &["a.txt"]), (name("a.txt"), vec![None]));
    let second = name("a (1).txt");
    assert_eq!(save(&to, &["a.txt"]), (second.clone(), vec![second]));
    let trip = ["trip/day/x", "trip/y"];
    assert_eq!(save(&to, &trip), (name("trip"), vec![None, None]));
    let moved = vec![name("trip (1)/day/x"), name("trip (1)/y")];
    assert_eq!(save(&to, &trip), (name("trip (1)"), moved));
    let several = (None, vec![None, name("a (2).txt")]);
    assert_eq!(save(&to, &["b.txt", "a.txt"]), several);
    assert_eq!(save(&to, &["b.txt", "trip/y"]).0, None);
    assert_eq!(save(&Recipient::Everyone, &["a.txt"]), (None, vec![None]));

    let unfinished = store.begin("phone", &to, &[meta("c", b"1")]).unwrap();
    assert_eq!(unfinished.saved_as, None);
}
