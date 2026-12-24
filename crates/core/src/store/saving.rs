//! From chunks to files. This is the only place that moves received data.
//!
//! 1. Chunks are written to a part in `.bumblebee/incoming` and synced, then recorded.
//! 2. When all of a file is there, a free name is chosen and recorded.
//! 3. The part moves to that name, which is synced, and the file is recorded as complete.
//!
//! What was recorded can so be relied on, even after a power cut, and whatever is cut off at any
//! point is picked up again by `save_waiting`. There is no other way to finish a file.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Seek, SeekFrom, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};

use super::{Store, path_text};
use crate::chunk::{self, CHUNK_SIZE, Frame};
use crate::{Error, Result, paths, secret};

/// Waiting for a disk one by one is slow; together, many small files share a wait.
const PARALLEL_SYNCS: usize = 16;

/// What has arrived of a file.
struct Incoming {
    size: u64,
    received: Vec<u8>,
}

/// A file that has all its data, but not its name yet.
struct Waiting {
    index: u32,
    path: String,
    size: u64,
    modified: i64,
    /// The name recorded for it, if it got that far before.
    location: Option<PathBuf>,
}

pub(super) fn has(bitmap: &[u8], chunk: u32) -> bool {
    bitmap[chunk as usize / 8] & (1 << (chunk % 8)) != 0
}

/// Whatever goes wrong with one of them must not keep the others waiting, or bumblebee from starting.
fn one_by_one(transfers: &[String], finish: impl Fn(&str)) {
    for transfer in transfers {
        let _ = catch_unwind(AssertUnwindSafe(|| finish(transfer)));
    }
}

/// The date that a device gave for a file, as milliseconds after 1970, which is `epoch`. `None` when
/// it is unknown, or when this system can't hold it: Windows ends much earlier than others.
fn date(epoch: SystemTime, milliseconds: i64) -> Option<SystemTime> {
    let after = u64::try_from(milliseconds)
        .ok()
        .filter(|after| *after > 0)?;
    epoch.checked_add(Duration::from_millis(after))
}

impl Store {
    /// Stores chunks. Sending a chunk twice is harmless, so senders can simply retry.
    pub fn receive(&self, transfer: &str, frames: &[Frame<'_>]) -> Result<()> {
        if !frames.iter().all(Frame::is_intact) {
            return Err(Error::ChecksumMismatch);
        }
        self.write_parts(transfer, frames)
            .map_err(|e| self.explain(e))?;
        self.save_waiting(transfer, false)
    }

    fn write_parts(&self, transfer: &str, frames: &[Frame<'_>]) -> Result<()> {
        let _writing = self.parts.read();
        // Small files arrive many to a request; read them together and mark them together.
        let mut files: HashMap<u32, Incoming> = HashMap::new();
        {
            let db = self.db();
            for frame in frames {
                if let Entry::Vacant(entry) = files.entry(frame.file) {
                    entry.insert(incoming(&db, transfer, frame.file)?);
                }
            }
        }
        let mut new: HashMap<u32, Vec<&Frame<'_>>> = HashMap::new();
        for frame in frames {
            let file = &files[&frame.file];
            if chunk::len(file.size, frame.chunk) != Some(frame.data.len() as u64) {
                return Err(Error::Invalid("the chunk does not fit the file".into()));
            }
            if !has(&file.received, frame.chunk) {
                new.entry(frame.file).or_default().push(frame);
            }
        }
        if new.is_empty() {
            return Ok(());
        }
        for (file, frames) in &new {
            write_part(&self.part_path(transfer, *file), frames)?;
        }
        let parts = new.keys().map(|file| self.part_path(transfer, *file));
        sync_files(&parts.collect::<Vec<_>>())?;
        let new_part = |file: &u32| files[file].received.iter().all(|byte| *byte == 0);
        if cfg!(target_vendor = "apple") || new.keys().any(new_part) {
            sync_folders([&*self.incoming_dir(transfer)]);
        }

        let mut db = self.db();
        let tx = db.transaction()?;
        for frame in frames {
            // Read again: other requests may have added chunks to the same file.
            let mut received = incoming(&tx, transfer, frame.file)?.received;
            if has(&received, frame.chunk) {
                continue;
            }
            received[frame.chunk as usize / 8] |= 1 << (frame.chunk % 8);
            tx.prepare_cached(
                "UPDATE files SET received = ?3, received_bytes = received_bytes + ?4
                 WHERE transfer = ?1 AND idx = ?2",
            )?
            .execute(params![transfer, frame.file, received, frame.data.len()])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Finishes every file of a transfer that has all its data. A file that cannot be saved is
    /// marked with the reason and does not hold up the others. `again` also tries those that are
    /// marked already; they stay marked until it works.
    pub(super) fn save_waiting(&self, transfer: &str, again: bool) -> Result<()> {
        let waiting = waiting_files(again);
        let for_computer: Option<bool> = self
            .db()
            .prepare_cached(&format!(
                "SELECT t.recipient = '@computer' FROM transfers t WHERE t.id = ?1 AND EXISTS
                 (SELECT 1 FROM files WHERE transfer = ?1 AND {waiting})"
            ))?
            .query_row([transfer], |r| r.get(0))
            .optional()?;
        match for_computer {
            None => Ok(()),
            Some(true) => self.save_to_computer(transfer, again),
            Some(false) => self.keep_for_devices(transfer),
        }
        .map_err(|e| self.explain(e))
    }

    /// Their parts are what other devices download; only empty files have none yet.
    fn keep_for_devices(&self, transfer: &str) -> Result<()> {
        let mut db = self.db();
        let waiting = waiting(&db, transfer, false)?;
        let mut empty = waiting.iter().filter(|f| f.size == 0).peekable();
        if empty.peek().is_some() {
            for file in empty {
                File::create(self.part_path(transfer, file.index))?;
            }
            sync_folders([&*self.incoming_dir(transfer)]);
        }
        let tx = db.transaction()?;
        for file in &waiting {
            tx.prepare_cached("UPDATE files SET complete = 1 WHERE transfer = ?1 AND idx = ?2")?
                .execute(params![transfer, file.index])?;
        }
        tx.commit()?;
        Ok(())
    }

    fn save_to_computer(&self, transfer: &str, again: bool) -> Result<()> {
        // Nobody may still be writing to a part when it moves.
        let _moving = self.parts.write();
        let mut db = self.db();
        // Read again: another request may have saved them while this one waited.
        let mut files = waiting(&db, transfer, again)?;
        if files.is_empty() {
            return Ok(());
        }
        if !self.incoming_dir(transfer).is_dir() {
            return Err(Error::Io(ErrorKind::NotFound.into()));
        }
        let folders = self.choose_folders(&mut db, transfer, &files)?;
        let interrupted: HashSet<u32> = files
            .iter()
            .filter(|f| f.location.is_some())
            .map(|f| f.index)
            .collect();
        self.choose_names(&mut db, transfer, &mut files, &folders)?;

        let mut saved: Vec<(u32, PathBuf)> = Vec::new();
        let mut problems: Vec<(u32, String)> = Vec::new();
        let mut stopped = None;
        for file in &files {
            let (folder, name) = self.wanted(&folders, &file.path);
            let interrupted = interrupted.contains(&file.index);
            match self.save_file(&db, transfer, file, &folder, name, interrupted) {
                Ok(location) => saved.push((file.index, location)),
                Err(Error::Io(error)) if self.folder_problem().is_none() => {
                    self.remove_empty_folders(&folder);
                    problems.push((file.index, problem(&error)));
                }
                Err(error) => {
                    stopped = Some(error);
                    break;
                }
            }
        }
        let mut changed: HashSet<&Path> = HashSet::new();
        for (_, path) in &saved {
            let folders = path.ancestors().skip(1);
            changed.extend(folders.take_while(|folder| folder.starts_with(&self.save_dir)));
        }
        sync_folders(changed);

        let tx = db.transaction()?;
        for (index, location) in &saved {
            tx.prepare_cached(
                "UPDATE files SET complete = 1, problem = NULL, location = ?3
                 WHERE transfer = ?1 AND idx = ?2",
            )?
            .execute(params![transfer, index, path_text(location)?])?;
        }
        for (index, problem) in &problems {
            tx.prepare_cached("UPDATE files SET problem = ?3 WHERE transfer = ?1 AND idx = ?2")?
                .execute(params![transfer, index, problem])?;
        }
        if saved.len() < files.len() {
            // The others choose a name again next time.
            tx.execute(
                "UPDATE files SET location = NULL
                 WHERE transfer = ?1 AND NOT complete AND location IS NOT NULL",
                [transfer],
            )?;
        }
        tx.commit()?;
        if let Some(error) = stopped {
            return Err(error);
        }
        let unfinished: bool = db
            .prepare_cached(
                "SELECT EXISTS (SELECT 1 FROM files WHERE transfer = ?1 AND NOT complete)",
            )?
            .query_row([transfer], |r| r.get(0))?;
        if !unfinished {
            // Whatever cannot be deleted now is deleted at the next start.
            let _ = fs::remove_dir_all(self.incoming_dir(transfer));
        }
        Ok(())
    }

    /// Where a file goes if the name is free: the folder and the name.
    fn wanted<'a>(&self, folders: &HashMap<String, PathBuf>, path: &'a str) -> (PathBuf, &'a str) {
        let Some((top, rest)) = path.split_once('/') else {
            return (self.save_dir.clone(), path);
        };
        match rest.rsplit_once('/') {
            Some((deeper, name)) => (folders[top].join(deeper), name),
            None => (folders[top].clone(), rest),
        }
    }

    /// Makes the folders at the top. Each gets a free name once, so its files stay together, and
    /// only now, so that a transfer that never saves anything leaves nothing behind.
    fn choose_folders(
        &self,
        db: &mut Connection,
        transfer: &str,
        files: &[Waiting],
    ) -> Result<HashMap<String, PathBuf>> {
        let mut folders: HashMap<String, PathBuf> = HashMap::new();
        let mut new: Vec<&str> = Vec::new();
        let mut chosen = HashSet::new();
        let tx = db.transaction()?;
        for file in files {
            let Some((top, _)) = file.path.split_once('/') else {
                continue;
            };
            if folders.contains_key(top) {
                continue;
            }
            let known: Option<String> = tx
                .prepare_cached("SELECT path FROM folders WHERE transfer = ?1 AND name = ?2")?
                .query_row([transfer, top], |r| r.get(0))
                .optional()?;
            let path = match known {
                Some(path) => path.into(),
                None => {
                    let path = paths::free_path(&self.save_dir, top, &chosen);
                    tx.prepare_cached("INSERT INTO folders VALUES (?1, ?2, ?3)")?
                        .execute([transfer, top, path_text(&path)?])?;
                    chosen.insert(path.clone());
                    new.push(top);
                    path
                }
            };
            folders.insert(top.to_string(), path);
        }
        tx.commit()?;
        for top in new {
            let path = folders.get_mut(top).expect("it was just added");
            // Any other error comes up again, and is reported, for each file in it.
            while fs::create_dir(&*path).is_err() && paths::is_taken(path) {
                *path = paths::free_path(&self.save_dir, top, &HashSet::new());
                db.execute(
                    "UPDATE folders SET path = ?3 WHERE transfer = ?1 AND name = ?2",
                    [transfer, top, path_text(path)?],
                )?;
            }
        }
        Ok(folders)
    }

    fn choose_names(
        &self,
        db: &mut Connection,
        transfer: &str,
        files: &mut [Waiting],
        folders: &HashMap<String, PathBuf>,
    ) -> Result<()> {
        let mut chosen: HashSet<PathBuf> =
            files.iter().filter_map(|f| f.location.clone()).collect();
        let tx = db.transaction()?;
        for file in files.iter_mut().filter(|f| f.location.is_none()) {
            let (folder, name) = self.wanted(folders, &file.path);
            let path = paths::free_path(&folder, name, &chosen);
            record_location(&tx, transfer, file.index, &path)?;
            chosen.insert(path.clone());
            file.location = Some(path);
        }
        tx.commit()?;
        Ok(())
    }

    /// Moves one file to the name chosen for it, or another if that was taken meanwhile, and says
    /// which. `interrupted` when an earlier try got as far as choosing that name, or further.
    fn save_file(
        &self,
        db: &Connection,
        transfer: &str,
        file: &Waiting,
        folder: &Path,
        name: &str,
        interrupted: bool,
    ) -> Result<PathBuf> {
        let part = self.part_path(transfer, file.index);
        let mut target = file.location.clone().expect("a name was chosen");
        if interrupted && file.size > 0 && !part.exists() && has_content(&target) {
            return Ok(target);
        }
        fs::create_dir_all(folder)?;
        // An empty file holds the name, because moving would replace whatever is there.
        loop {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
            {
                Ok(_) => break,
                Err(_) if interrupted && is_empty_file(&target) => break,
                Err(_) if paths::is_taken(&target) => {
                    target = paths::free_path(folder, name, &HashSet::new());
                    record_location(db, transfer, file.index, &target)?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        let data = if file.size > 0 { &part } else { &target };
        if let Some(modified) = date(UNIX_EPOCH, file.modified) {
            // Only the date is lost if the file system refuses it.
            let _ = OpenOptions::new()
                .write(true)
                .open(data)
                .and_then(|f| f.set_modified(modified));
        }
        if file.size > 0
            && let Err(error) = fs::rename(&part, &target)
        {
            let _ = fs::remove_file(&target);
            return Err(error.into());
        }
        Ok(target)
    }

    /// Removes a folder made for a file that then could not be saved, and those around it, as far
    /// as they are empty. The one at the top stays until the transfer is removed.
    fn remove_empty_folders(&self, folder: &Path) {
        for folder in folder.ancestors() {
            let in_top = folder.parent().is_some_and(|p| p != self.save_dir);
            if !in_top || !folder.starts_with(&self.save_dir) || fs::remove_dir(folder).is_err() {
                return;
            }
        }
    }

    /// Asks again for data that was recorded but is not on the disk.
    pub(super) fn forget_lost_parts(&self, db: &mut Connection, transfer: &str) -> Result<()> {
        // Fails when it is there, or when the whole save folder is gone.
        let _ = fs::create_dir(self.incoming_dir(transfer));
        let started: Vec<(u32, Option<String>)> = db
            .prepare_cached(
                "SELECT idx, location FROM files
                 WHERE transfer = ?1 AND NOT complete AND received_bytes > 0",
            )?
            .query_map([transfer], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let tx = db.transaction()?;
        for (index, location) in started {
            let moved = location.is_some_and(|path| has_content(Path::new(&path)));
            if !moved && !self.part_path(transfer, index).exists() {
                tx.execute(
                    "UPDATE files SET received = zeroblob(length(received)), received_bytes = 0,
                     location = NULL, problem = NULL WHERE transfer = ?1 AND idx = ?2",
                    params![transfer, index],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Tries again to save every file that could not be saved, because the reason may be gone.
    /// Returns how many are left.
    pub fn retry_problems(&self) -> Result<u64> {
        let transfers: Vec<String> = self
            .db()
            .prepare_cached("SELECT DISTINCT transfer FROM files WHERE problem IS NOT NULL")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for transfer in transfers {
            self.save_unasked(&transfer)?;
        }
        let count = "SELECT COUNT(problem) FROM files";
        Ok(self.db().query_row(count, [], |r| r.get(0))?)
    }

    /// Finishes a transfer without its sender, who may then send the same again.
    fn save_unasked(&self, transfer: &str) -> Result<()> {
        self.save_waiting(transfer, true)?;
        self.db().execute(
            "UPDATE transfers SET sender_unaware = 1 WHERE id = ?1 AND NOT EXISTS
             (SELECT 1 FROM files WHERE transfer = ?1 AND NOT complete)",
            [transfer],
        )?;
        Ok(())
    }

    /// Picks up what the last run left: data of transfers that are gone or done, and files that
    /// were being saved.
    pub(super) fn clean_up(&self) -> Result<()> {
        let list = |sql: &str| -> Result<Vec<String>> {
            let db = self.db();
            let mut query = db.prepare(sql)?;
            let ids = query.query_map([], |r| r.get(0))?;
            Ok(ids.collect::<Result<_, _>>()?)
        };
        let needed: HashSet<String> = list(
            "SELECT id FROM transfers WHERE recipient <> '@computer'
             UNION SELECT transfer FROM files WHERE NOT complete",
        )?
        .into_iter()
        .collect();
        for folder in fs::read_dir(self.state_dir.join("incoming"))? {
            let folder = folder?;
            if !folder
                .file_name()
                .to_str()
                .is_some_and(|id| needed.contains(id))
            {
                let _ = fs::remove_dir_all(folder.path());
            }
        }
        self.finish_interrupted()
    }

    /// Saves files that have all their data, and asks again for data that was lost.
    pub(super) fn finish_interrupted(&self) -> Result<()> {
        let unfinished: Vec<String> = self
            .db()
            .prepare("SELECT DISTINCT transfer FROM files WHERE NOT complete")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        one_by_one(&unfinished, |transfer| {
            // It must be possible to start with a full disk. Going on with the transfer does all
            // of this again.
            let _ = self.forget_lost_parts(&mut self.db(), transfer);
            let _ = self.save_unasked(transfer);
        });
        Ok(())
    }

    /// What keeps every file from being saved, as long as it does: `SaveFolderMissing` or
    /// `SaveFolderLocked`, or `DiskFull` until another piece fits. Only looks after something could
    /// not be saved, or `look_for_folder` missed it.
    pub fn save_problem(&self) -> Option<Error> {
        if !self.save_failed.load(Relaxed) {
            return None;
        }
        let is_full = || fs4::available_space(&self.save_dir).is_ok_and(|left| left < CHUNK_SIZE);
        let problem = self
            .folder_problem()
            .or_else(|| is_full().then_some(Error::DiskFull));
        self.save_failed.store(problem.is_some(), Relaxed);
        problem
    }

    /// `SaveFolderMissing` when it is not there. Writes nothing and reads no file, so it does not
    /// keep a disk awake, but it can take long with a drive on the network.
    pub fn look_for_folder(&self) -> Option<Error> {
        if self.incoming().is_dir() {
            return None;
        }
        self.save_failed.store(true, Relaxed);
        Some(Error::SaveFolderMissing(self.save_folder_name()))
    }

    fn incoming(&self) -> PathBuf {
        self.state_dir.join("incoming")
    }

    pub(super) fn folder_problem(&self) -> Option<Error> {
        let incoming = self.incoming();
        if !incoming.is_dir() {
            return Some(Error::SaveFolderMissing(self.save_folder_name()));
        }
        let is_locked = |folder: &Path| {
            let path = folder.join(format!(".bumblebee-{}", secret::id()));
            let tried = File::create(&path);
            let _ = fs::remove_file(path);
            tried.is_err_and(|e| is_refused(&e))
        };
        (is_locked(&self.save_dir) || is_locked(&incoming)).then_some(Error::SaveFolderLocked)
    }

    /// When the save folder is missing or locked, everything fails in some way; say that instead.
    pub(super) fn explain(&self, error: Error) -> Error {
        if matches!(error, Error::DiskFull) {
            self.save_failed.store(true, Relaxed);
        }
        if !matches!(error, Error::Io(_) | Error::Database(_)) {
            return error;
        }
        match self.folder_problem() {
            Some(problem) => {
                self.save_failed.store(true, Relaxed);
                problem
            }
            None => error,
        }
    }
}

/// The same words as in the index `files_waiting`, so that SQLite uses it.
const WAITING: &str = "received_bytes = size AND NOT complete AND problem IS NULL";

fn waiting_files(again: bool) -> &'static str {
    match again {
        true => "received_bytes = size AND NOT complete",
        false => WAITING,
    }
}

fn waiting(db: &Connection, transfer: &str, again: bool) -> Result<Vec<Waiting>> {
    let waiting = waiting_files(again);
    let mut query = db.prepare_cached(&format!(
        "SELECT idx, path, size, modified, location FROM files
         WHERE transfer = ?1 AND {waiting} ORDER BY idx"
    ))?;
    let files = query.query_map([transfer], |r| {
        Ok(Waiting {
            index: r.get(0)?,
            path: r.get(1)?,
            size: r.get(2)?,
            modified: r.get(3)?,
            location: r.get::<_, Option<String>>(4)?.map(Into::into),
        })
    })?;
    Ok(files.collect::<Result<_, _>>()?)
}

fn incoming(db: &Connection, transfer: &str, index: u32) -> Result<Incoming> {
    db.prepare_cached("SELECT size, received FROM files WHERE transfer = ?1 AND idx = ?2")?
        .query_row(params![transfer, index], |r| {
            Ok(Incoming {
                size: r.get(0)?,
                received: r.get(1)?,
            })
        })
        .optional()?
        .ok_or(Error::NotFound)
}

fn record_location(db: &Connection, transfer: &str, index: u32, path: &Path) -> Result<()> {
    db.prepare_cached("UPDATE files SET location = ?3 WHERE transfer = ?1 AND idx = ?2")?
        .execute(params![transfer, index, path_text(path)?])?;
    Ok(())
}

fn has_content(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn is_empty_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == 0)
}

fn is_refused(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem
    )
}

/// Why a file could not be saved, for the person who sent it.
fn problem(error: &io::Error) -> String {
    match error.kind() {
        ErrorKind::AlreadyExists | ErrorKind::NotADirectory => {
            "Another file has the name of its folder.".into()
        }
        _ if is_refused(error) => "The computer does not allow saving it there.".into(),
        ErrorKind::InvalidInput | ErrorKind::InvalidFilename => {
            "The computer’s disk does not allow this name.".into()
        }
        _ => "The computer could not save it.".into(),
    }
}

fn write_part(path: &Path, frames: &[&Frame<'_>]) -> io::Result<()> {
    let mut part = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    for frame in frames {
        part.seek(SeekFrom::Start(u64::from(frame.chunk) * CHUNK_SIZE))?;
        part.write_all(frame.data)?;
    }
    Ok(())
}

/// Returns when the data is on the disk, not only on its way. Much faster when all files are
/// written before the first is synced. They are opened again, because a process may not have as
/// many open as fit in a request.
fn sync_files(paths: &[PathBuf]) -> io::Result<()> {
    let sync = |paths: &[PathBuf]| paths.iter().try_for_each(|path| sync_file(path));
    if let [_] = paths {
        return sync(paths);
    }
    std::thread::scope(|scope| {
        let threads: Vec<_> = paths
            .chunks(paths.len().div_ceil(PARALLEL_SYNCS))
            .map(|paths| scope.spawn(move || sync(paths)))
            .collect();
        threads.into_iter().try_for_each(|thread| {
            let panicked = |_| Err(io::Error::other("the disk could not be synced"));
            thread.join().unwrap_or_else(panicked)
        })
    })
}

fn sync_file(path: &Path) -> io::Result<()> {
    let file = OpenOptions::new().write(true).open(path)?;
    // On a Mac `sync_data` empties the memory of the whole drive, which takes long. This only
    // hands the data to the drive; `sync_folders` does the rest once for all files.
    #[cfg(target_vendor = "apple")]
    let synced = rustix::fs::fsync(&file).map_err(io::Error::from);
    #[cfg(not(target_vendor = "apple"))]
    let synced = file.sync_data();
    match synced {
        // Some network drives can't do it. Files can still be saved there.
        Err(e) if matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput) => Ok(()),
        synced => synced,
    }
}

/// Makes the names in these folders last. Not every system or disk can do this, and it is no
/// reason to refuse a file.
fn sync_folders<'a>(folders: impl IntoIterator<Item = &'a Path>) {
    if !cfg!(unix) {
        return;
    }
    let mut last = None;
    for folder in folders.into_iter().filter_map(|f| File::open(f).ok()) {
        #[cfg(target_vendor = "apple")]
        let _ = rustix::fs::fsync(&folder);
        #[cfg(not(target_vendor = "apple"))]
        let _ = folder.sync_all();
        last = Some(folder);
    }
    // On a Mac this empties the memory of the whole drive, which takes long, so only once.
    if cfg!(target_vendor = "apple")
        && let Some(folder) = last
    {
        let _ = folder.sync_all();
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn a_date_that_the_system_cannot_hold_is_left_out() {
        let mut latest = UNIX_EPOCH;
        for bit in (0..64).rev() {
            let later = latest.checked_add(Duration::from_secs(1 << bit));
            latest = later.unwrap_or(latest);
        }
        assert_eq!(date(latest, 2000), None);
        for unknown in [i64::MIN, -1, 0] {
            assert_eq!(date(UNIX_EPOCH, unknown), None);
        }
        let known = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
        assert_eq!(date(UNIX_EPOCH, 1_700_000_000_123), Some(known));
    }

    #[test]
    fn a_transfer_that_goes_wrong_does_not_stop_the_others() {
        let finished = RefCell::new(Vec::new());
        one_by_one(&["a", "b", "c"].map(String::from), |transfer| {
            assert_ne!(transfer, "b", "this one goes wrong on purpose");
            finished.borrow_mut().push(transfer.to_string());
        });
        assert_eq!(finished.into_inner(), ["a", "c"]);
    }
}
