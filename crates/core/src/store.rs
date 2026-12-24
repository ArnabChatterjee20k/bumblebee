mod saving;

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, MutexGuard, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::chunk::{self, CHUNK_SIZE};
use crate::{Error, Result, paths, secret};

const STATE_DIR: &str = ".bumblebee";
/// Enough to note down that a transfer was removed.
const SPARE: usize = 1024 * 1024;
const MAX_FILES: usize = 200_000;
/// For all files together, 8 TiB. What is remembered per chunk stays small up to here.
const MAX_CHUNKS: u64 = 1 << 20;

/// Files being received and sent, kept in one folder so an interrupted transfer can go on
/// after a restart. All methods block; call them off the async runtime.
pub struct Store {
    db: Mutex<Connection>,
    save_dir: PathBuf,
    state_dir: PathBuf,
    /// Shared by those who write parts of files, exclusive for whoever moves or deletes them.
    /// Always taken before `db`.
    parts: RwLock<()>,
    /// The disk, or the system, refuses names that Windows does.
    windows_names: bool,
    /// The save folder was missing or locked, or the disk full, when something was to be saved.
    save_failed: AtomicBool,
    /// Transfers offered from this computer during this run.
    offered: Mutex<HashSet<String>>,
    /// Kept locked, so that no other process uses the folder. `None` if opening it again failed.
    lock: Mutex<Option<File>>,
}

/// Who a transfer is for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "id")]
pub enum Recipient {
    /// This computer: files land in the save folder.
    Computer,
    /// Every connected device.
    Everyone,
    Device(String),
}

impl Recipient {
    fn to_column(&self) -> &str {
        match self {
            Recipient::Computer => "@computer",
            Recipient::Everyone => "@everyone",
            Recipient::Device(id) => id,
        }
    }

    fn from_column(value: String) -> Self {
        match value.as_str() {
            "@computer" => Recipient::Computer,
            "@everyone" => Recipient::Everyone,
            _ => Recipient::Device(value),
        }
    }
}

/// One file as the sender describes it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileMeta {
    pub path: String,
    pub size: u64,
    /// Milliseconds since 1970.
    #[serde(default)]
    pub modified: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: String,
    /// `None` when this computer is the sender.
    pub sender: Option<String>,
    pub recipient: Recipient,
    pub label: String,
    pub files: u64,
    pub size: u64,
    pub received: u64,
    /// Nothing more to send: every file was saved, or could not be.
    pub complete: bool,
    /// How many files could not be saved. `FileEntry::problem` says why.
    pub problems: u64,
    /// The name in the save folder of the one file or folder this was, once it is there. It may
    /// have got a number. `None` when there were several; `FileEntry::saved_as` has those.
    pub saved_as: Option<String>,
    /// Taken off the sender's list, or off the list of this computer.
    #[serde(skip)]
    pub off_sender_list: bool,
    #[serde(skip)]
    pub off_owner_list: bool,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub index: u32,
    pub path: String,
    pub size: u64,
    pub complete: bool,
    /// Why it could not be saved under its name. It is tried again from time to time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    /// Its path in the save folder, when it is another than `path`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_as: Option<String>,
}

/// A finished file that can be read from `location`.
#[derive(Debug, Clone)]
pub struct TransferFile {
    pub index: u32,
    pub path: String,
    pub size: u64,
    pub modified: i64,
    pub location: PathBuf,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Makes a name another device gave itself short and printable.
pub fn clean_device_name(name: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(40).collect();
    match name.trim() {
        "" => "Unnamed device".to_string(),
        name => name.to_string(),
    }
}

fn path_text(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| Error::Invalid(format!("{} is not valid text", path.display())))
}

impl Store {
    /// Opens the store for `save_dir`, creating it if needed. Only one process may hold it.
    pub fn open(save_dir: &Path) -> Result<Self> {
        fs::create_dir_all(save_dir)?;
        let save_dir = std::path::absolute(save_dir)?;
        path_text(&save_dir)?;
        let state_dir = save_dir.join(STATE_DIR);
        fs::create_dir_all(state_dir.join("incoming"))?;
        // It holds files that are for one device only.
        #[cfg(unix)]
        fs::set_permissions(
            &state_dir,
            std::os::unix::fs::PermissionsExt::from_mode(0o700),
        )?;
        let lock = File::create(state_dir.join("lock"))?;
        if lock.try_lock().is_err() {
            return Err(Error::AlreadyRunning(save_dir.display().to_string()));
        }
        let db = open_records(&state_dir, OpenFlags::default(), &HashSet::new())?;
        let store = Self {
            db: Mutex::new(db),
            parts: RwLock::new(()),
            save_failed: AtomicBool::new(false),
            windows_names: cfg!(windows) || !allows_any_name(&state_dir),
            save_dir,
            state_dir,
            offered: Mutex::default(),
            lock: Mutex::new(Some(lock)),
        };
        store.clean_up()?;
        store.keep_spare();
        Ok(store)
    }

    /// Goes on with the drive that is there now, if the save folder is on one that was unplugged
    /// and plugged in again. Everything else would go on using the records of the drive that is
    /// gone, some of it without an error. Cheap when nothing changed.
    pub fn reopen_if_replaced(&self) -> Result<()> {
        let mut held = lock(&self.lock);
        // Missing while the drive is out.
        let path = self.state_dir.join("lock");
        let Ok(found) = OpenOptions::new().write(true).open(path) else {
            return Ok(());
        };
        // The one we hold can't be locked twice, so this one is another.
        if found.try_lock().is_err() || self.folder_problem().is_some() {
            return Ok(());
        }
        {
            let _nobody_writes = self.parts.write();
            let mut db = self.db();
            // Closed first, because SQLite may take both for the same file.
            *held = None;
            *db = Connection::open_in_memory()?;
            let existing = OpenFlags::default() - OpenFlags::SQLITE_OPEN_CREATE;
            *db = open_records(&self.state_dir, existing, &lock(&self.offered))?;
            *held = Some(found);
        }
        self.finish_interrupted()
    }

    pub fn save_dir(&self) -> &Path {
        &self.save_dir
    }

    /// Without the path, which is only for this computer's owner.
    pub fn save_folder_name(&self) -> String {
        let name = self.save_dir.file_name();
        let name = name.unwrap_or(self.save_dir.as_os_str());
        name.to_string_lossy().into_owned()
    }

    /// The path from the save folder on, with `/` on every system.
    fn in_save_dir(&self, location: &str) -> Option<String> {
        let path = Path::new(location).strip_prefix(&self.save_dir).ok()?;
        let parts: Option<Vec<&str>> = path.iter().map(|part| part.to_str()).collect();
        Some(parts?.join("/"))
    }

    pub(crate) fn db(&self) -> MutexGuard<'_, Connection> {
        lock(&self.db)
    }

    /// Which cookie browsers got for this folder from versions that had one for each folder.
    pub fn earlier_server_id(&self) -> Result<Option<String>> {
        let db = self.db();
        let mut query = db.prepare("SELECT value FROM settings WHERE key = 'server-id'")?;
        Ok(query.query_row([], |r| r.get(0)).optional()?)
    }

    // Devices

    /// The devices that sent something here or were sent something.
    pub fn device_ids(&self) -> Result<HashSet<String>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT sender FROM transfers WHERE sender IS NOT NULL
             UNION SELECT recipient FROM transfers WHERE recipient NOT LIKE '@%'",
        )?;
        let ids = query.query_map([], |r| r.get(0))?;
        Ok(ids.collect::<Result<_, _>>()?)
    }

    /// Forgets everything a device sent or was waiting for.
    pub fn forget_device(&self, id: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let removed = forget_transfers(&tx, "sender = ?1 OR recipient = ?1", id)?;
        tx.commit()?;
        drop(db);
        self.delete_data(&removed);
        Ok(())
    }

    // Transfers

    pub fn transfers(&self) -> Result<Vec<Transfer>> {
        let db = self.db();
        let mut query = db.prepare_cached(&format!(
            "{SELECT_TRANSFER} GROUP BY t.id ORDER BY t.created DESC, t.id"
        ))?;
        let transfers = query
            .query_map([], read_transfer)?
            .collect::<Result<_, _>>()?;
        Ok(transfers)
    }

    pub fn transfer(&self, id: &str) -> Result<Transfer> {
        self.db()
            .query_row(
                &format!("{SELECT_TRANSFER} WHERE t.id = ?1 GROUP BY t.id"),
                [id],
                read_transfer,
            )
            .optional()?
            .ok_or(Error::NotFound)
    }

    pub fn files(&self, transfer: &str) -> Result<Vec<FileEntry>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT f.idx, f.path, f.size, f.complete, f.problem,
             CASE WHEN f.complete AND t.recipient = '@computer' THEN f.location END
             FROM files f JOIN transfers t ON t.id = f.transfer WHERE t.id = ?1 ORDER BY f.idx",
        )?;
        let files = query
            .query_map([transfer], |r| {
                let path: String = r.get(1)?;
                let location: Option<String> = r.get(5)?;
                let saved_as = location.and_then(|location| self.in_save_dir(&location));
                Ok(FileEntry {
                    index: r.get(0)?,
                    saved_as: saved_as.filter(|saved_as| *saved_as != path),
                    path,
                    size: r.get(2)?,
                    complete: r.get(3)?,
                    problem: r.get(4)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(files)
    }

    /// Finished files of a transfer that other devices can download.
    pub fn downloads(&self, transfer: &str, index: Option<u32>) -> Result<Vec<TransferFile>> {
        self.finished_files(&self.db(), transfer, index)
    }

    fn finished_files(
        &self,
        db: &Connection,
        transfer: &str,
        index: Option<u32>,
    ) -> Result<Vec<TransferFile>> {
        let mut query = db.prepare_cached(
            "SELECT idx, path, size, modified, location FROM files
             WHERE transfer = ?1 AND complete AND (?2 IS NULL OR idx = ?2) ORDER BY idx",
        )?;
        let files = query
            .query_map(params![transfer, index], |r| {
                let index = r.get(0)?;
                let location: Option<String> = r.get(4)?;
                Ok(TransferFile {
                    index,
                    path: r.get(1)?,
                    size: r.get(2)?,
                    modified: r.get(3)?,
                    location: location.map_or_else(|| self.part_path(transfer, index), Into::into),
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(files)
    }

    /// Starts receiving files. If the same device already began sending exactly these files to
    /// the same recipient and did not finish, that transfer is returned so it can go on.
    pub fn begin(
        &self,
        sender: &str,
        recipient: &Recipient,
        files: &[FileMeta],
    ) -> Result<Transfer> {
        if files.is_empty() {
            return Err(Error::Invalid("no files were chosen".into()));
        }
        if files.len() > MAX_FILES {
            return Err(Error::Invalid(format!(
                "more than {MAX_FILES} files; send them in parts"
            )));
        }
        if files.iter().map(|f| chunk::count(f.size)).sum::<u64>() > MAX_CHUNKS {
            let most = (MAX_CHUNKS * CHUNK_SIZE) >> 40;
            return Err(Error::Invalid(format!(
                "more than {most} TiB; send it in parts"
            )));
        }
        let cleaned = files
            .iter()
            .map(|f| paths::clean(&f.path, self.windows_names))
            .collect::<Result<Vec<_>>>()?;
        let fingerprint = fingerprint(sender, recipient, files);
        let id = self
            .find_or_insert(sender, recipient, files, &cleaned, &fingerprint)
            .map_err(|e| self.explain(e))?;
        self.save_waiting(&id, true)?;
        self.transfer(&id)
    }

    /// One step, so the same request twice at the same time cannot add two transfers.
    fn find_or_insert(
        &self,
        sender: &str,
        recipient: &Recipient,
        files: &[FileMeta],
        cleaned: &[String],
        fingerprint: &str,
    ) -> Result<String> {
        let mut db = self.db();
        let unfinished = db
            .query_row(
                "SELECT t.id FROM transfers t WHERE t.fingerprint = ?1 AND EXISTS
                 (SELECT 1 FROM files f WHERE f.transfer = t.id AND NOT f.complete)",
                [fingerprint],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(id) = unfinished {
            self.forget_lost_parts(&mut db, &id)?;
            return Ok(id);
        }
        if let Some(id) = self.finished_unaware(&db, fingerprint)? {
            return Ok(id);
        }

        let id = secret::id();
        // If this is cut short, the folder is deleted at the next start.
        fs::create_dir(self.incoming_dir(&id))?;
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO transfers (id, sender, recipient, label, fingerprint, created)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                sender,
                recipient.to_column(),
                label(cleaned),
                fingerprint,
                now()
            ],
        )?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO files (transfer, idx, path, size, modified, received)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for (index, (file, path)) in files.iter().zip(cleaned).enumerate() {
                let bitmap = vec![0u8; chunk::count(file.size).div_ceil(8) as usize];
                insert.execute(params![id, index, path, file.size, file.modified, bitmap])?;
            }
        }
        tx.commit()?;
        Ok(id)
    }

    /// A transfer that was finished at a start after a crash, while its sender still thinks it was
    /// cut off. Only as long as its files are there; else they are wanted once more.
    fn finished_unaware(&self, db: &Connection, fingerprint: &str) -> Result<Option<String>> {
        let found: Option<String> = db
            .query_row(
                "UPDATE transfers SET sender_unaware = 0
                 WHERE fingerprint = ?1 AND sender_unaware RETURNING id",
                [fingerprint],
                |r| r.get(0),
            )
            .optional()?;
        let Some(id) = found else { return Ok(None) };
        let files = self.finished_files(db, &id, None)?;
        let all_there = files.iter().all(|file| file.location.exists());
        Ok(all_there.then_some(id))
    }

    /// Offers files from this computer without copying them. Folders are walked; links and
    /// anything unreadable are skipped and reported back.
    pub fn offer(&self, roots: &[PathBuf]) -> Result<(Transfer, Vec<String>)> {
        let mut skipped = Vec::new();
        let mut found = Vec::new();
        for root in roots {
            // Resolves "." and "..", so the folder has a name.
            let root = fs::canonicalize(root)
                .map_err(|e| Error::Invalid(format!("cannot read {}: {e}", root.display())))?;
            let base = root.parent().unwrap_or(&root).to_path_buf();
            for entry in WalkDir::new(&root).sort_by_file_name() {
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(error) => {
                        skipped.push(error.to_string());
                        continue;
                    }
                };
                if entry.file_type().is_dir() {
                    if entry.file_name() == STATE_DIR {
                        skipped.push(format!(
                            "{} (bumblebee's own files)",
                            entry.path().display()
                        ));
                    }
                    continue;
                }
                if entry
                    .path()
                    .components()
                    .any(|c| c.as_os_str() == STATE_DIR)
                {
                    continue;
                }
                let relative = entry.path().strip_prefix(&base).ok().and_then(|p| {
                    let parts: Option<Vec<_>> =
                        p.components().map(|c| c.as_os_str().to_str()).collect();
                    parts.map(|p| p.join("/"))
                });
                let metadata = entry.metadata().ok().filter(|m| m.is_file());
                match (relative, metadata, entry.path().to_str()) {
                    (Some(path), Some(metadata), Some(location)) => {
                        let modified = metadata
                            .modified()
                            .ok()
                            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
                            .map_or(0, |d| d.as_millis() as i64);
                        found.push((path, metadata.len(), modified, location.to_string()));
                    }
                    _ => skipped.push(format!(
                        "{} (a link or special file)",
                        entry.path().display()
                    )),
                }
            }
        }
        if found.is_empty() {
            return Err(Error::Invalid("there are no files to send".into()));
        }
        let id = secret::id();
        let names: Vec<String> = found.iter().map(|f| f.0.clone()).collect();
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO transfers (id, sender, recipient, label, fingerprint, created)
                 VALUES (?1, NULL, ?2, ?3, '', ?4)",
                params![id, Recipient::Everyone.to_column(), label(&names), now()],
            )?;
            for (index, (path, size, modified, location)) in found.iter().enumerate() {
                tx.execute(
                    "INSERT INTO files (transfer, idx, path, size, modified, received,
                     received_bytes, location, complete)
                     VALUES (?1, ?2, ?3, ?4, ?5, x'', ?4, ?6, 1)",
                    params![id, index, path, size, modified, location],
                )?;
            }
            tx.commit()?;
        }
        lock(&self.offered).insert(id.clone());
        Ok((self.transfer(&id)?, skipped))
    }

    /// Chunks still to be sent, per unfinished file.
    pub fn missing(&self, transfer: &str) -> Result<Vec<(u32, Vec<u32>)>> {
        // What could not be saved needs no more data, only another try.
        self.save_waiting(transfer, true)?;
        let db = self.db();
        db.prepare_cached(
            "UPDATE transfers SET sender_unaware = 0 WHERE id = ?1 AND sender_unaware",
        )?
        .execute([transfer])?;
        let mut query = db.prepare_cached(
            "SELECT idx, size, received FROM files
             WHERE transfer = ?1 AND NOT complete AND problem IS NULL ORDER BY idx",
        )?;
        let files = query
            .query_map([transfer], |r| {
                let (index, size, bitmap): (u32, u64, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                let chunks = (0..chunk::count(size) as u32)
                    .filter(|&c| !saving::has(&bitmap, c))
                    .collect();
                Ok((index, chunks))
            })?
            .collect::<Result<_, _>>()?;
        Ok(files)
    }

    /// Takes a finished transfer off the lists of one side or both. The other side still has it;
    /// when nobody does, it is removed. Saved files stay.
    pub fn take_off_list(&self, id: &str, sender: bool, owner: bool) -> Result<()> {
        let nobody = self.even_on_a_full_disk(id, || {
            let mut db = self.db();
            // Without it, an error at the very end of writing would go unnoticed.
            let tx = db.transaction()?;
            let nobody: Option<bool> = tx
                .query_row(
                    "UPDATE transfers SET off_sender_list = off_sender_list OR ?2,
                     off_owner_list = off_owner_list OR ?3,
                     sender_unaware = sender_unaware AND NOT ?2
                     WHERE id = ?1 RETURNING off_sender_list AND off_owner_list",
                    params![id, sender, owner],
                    |r| r.get(0),
                )
                .optional()?;
            tx.commit()?;
            Ok(nobody)
        })?;
        match nobody.ok_or(Error::NotFound)? {
            true => self.remove_transfer(id),
            false => Ok(()),
        }
    }

    /// Forgets a transfer and deletes the copies bumblebee made for it. Files already saved on
    /// this computer, and files offered from it, are left alone.
    pub fn remove_transfer(&self, id: &str) -> Result<()> {
        let removed = self.even_on_a_full_disk(id, || {
            let mut db = self.db();
            let tx = db.transaction()?;
            let removed = forget_transfers(&tx, "id = ?1", id)?;
            tx.commit()?;
            Ok(removed)
        })?;
        if removed.ids.is_empty() {
            return Err(Error::NotFound);
        }
        self.delete_data(&removed);
        lock(&self.offered).remove(id);
        Ok(())
    }

    /// Writes down that a transfer is no longer wanted. That needs space too, so when there is none
    /// its data goes first. If this is cut short, the data is asked for again, as after any loss.
    fn even_on_a_full_disk<T>(&self, id: &str, write: impl Fn() -> Result<T>) -> Result<T> {
        let written = match write() {
            Err(Error::DiskFull) => {
                let _nobody_writes = self.parts.write();
                let _ = fs::remove_dir_all(self.incoming_dir(id));
                let _ = fs::remove_file(self.spare());
                write()
            }
            written => written,
        };
        self.keep_spare();
        written
    }

    /// The transfers are gone from the records by now, so an error here is not worth reporting:
    /// the next start deletes what is left.
    fn delete_data(&self, removed: &Removed) {
        // Whoever is still writing for them finishes first, and nobody starts again.
        drop(self.parts.write());
        for folder in &removed.folders {
            // Fails when there is something in it.
            let _ = fs::remove_dir(folder);
        }
        for id in &removed.ids {
            let _ = fs::remove_dir_all(self.incoming_dir(id));
        }
    }

    /// Takes up space that can be given back when the disk is full.
    fn spare(&self) -> PathBuf {
        self.state_dir.join("spare")
    }

    fn keep_spare(&self) {
        let spare = self.spare();
        if !spare.exists() && fs::write(&spare, vec![0; SPARE]).is_err() {
            let _ = fs::remove_file(spare);
        }
    }

    fn incoming_dir(&self, transfer: &str) -> PathBuf {
        self.state_dir.join("incoming").join(transfer)
    }

    fn part_path(&self, transfer: &str, index: u32) -> PathBuf {
        self.incoming_dir(transfer).join(index.to_string())
    }
}

/// Transfers that were just deleted from the database.
struct Removed {
    ids: Vec<String>,
    /// Made in the save folder for files that had not all arrived.
    folders: Vec<String>,
}

fn forget_transfers(tx: &Connection, which: &str, id: &str) -> Result<Removed> {
    let list = |sql: String| -> Result<Vec<String>> {
        let mut query = tx.prepare(&sql)?;
        let rows = query.query_map([id], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    };
    let folders = list(format!(
        "SELECT d.path FROM folders d JOIN transfers t ON t.id = d.transfer WHERE ({which})
         AND EXISTS (SELECT 1 FROM files f WHERE f.transfer = t.id AND NOT f.complete)"
    ))?;
    let ids = list(format!("DELETE FROM transfers WHERE {which} RETURNING id"))?;
    Ok(Removed { ids, folders })
}

/// A panic elsewhere cannot leave these half-changed, SQLite included.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Opens the database. Of the files offered from this computer, only `offered` stay.
fn open_records(
    state_dir: &Path,
    flags: OpenFlags,
    offered: &HashSet<String>,
) -> Result<Connection> {
    let mut db = Connection::open_with_flags(state_dir.join("state.db"), flags)?;
    // On closing, SQLite tidies up and deletes a file by its path. After a drive was plugged in
    // again that could be the newest records, because SQLite only compares the inode number.
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    // A finished file is reported to the sender, who then forgets it.
    db.pragma_update(None, "synchronous", "FULL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    update_tables(&mut db)?;
    // Files offered with `bumblebee send` belong to the run that offered them.
    let earlier: Vec<String> = db
        .prepare("SELECT id FROM transfers WHERE sender IS NULL")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for id in earlier.iter().filter(|id| !offered.contains(*id)) {
        db.execute("DELETE FROM transfers WHERE id = ?1", [id])?;
    }
    Ok(db)
}

/// Creates the tables, or changes those of an earlier version without losing anything.
fn update_tables(db: &mut Connection) -> Result<()> {
    const VERSION: u32 = 3;
    let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    // Writes nothing, because it must be possible to start with a full disk.
    if version == VERSION {
        return Ok(());
    }
    let tx = db.transaction()?;
    if version > VERSION {
        return Err(Error::Invalid(
            "a newer version of bumblebee was used with this folder; update this one".into(),
        ));
    }
    if version < 1 {
        // The first version did not number itself, so these may be there. Settings and devices are
        // in `computer.rs` now; these two tables are only read to move what older versions left.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS devices (
                 id TEXT PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL,
                 session TEXT NOT NULL UNIQUE);
             CREATE TABLE IF NOT EXISTS transfers (
                 id TEXT PRIMARY KEY, sender TEXT, recipient TEXT NOT NULL, label TEXT NOT NULL,
                 fingerprint TEXT NOT NULL, created INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS transfers_fingerprint ON transfers (fingerprint);
             CREATE TABLE IF NOT EXISTS files (
                 transfer TEXT NOT NULL REFERENCES transfers (id) ON DELETE CASCADE,
                 idx INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
                 modified INTEGER NOT NULL, received BLOB NOT NULL,
                 received_bytes INTEGER NOT NULL DEFAULT 0, destination TEXT NOT NULL,
                 reserved TEXT, complete INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (transfer, idx)) WITHOUT ROWID;",
        )?;
    }
    if version < 2 {
        // A folder used to be made, and put in each `destination`, when the transfer began.
        tx.execute_batch(
            "CREATE TABLE folders (
                 transfer TEXT NOT NULL REFERENCES transfers (id) ON DELETE CASCADE,
                 name TEXT NOT NULL, path TEXT NOT NULL,
                 PRIMARY KEY (transfer, name)) WITHOUT ROWID;
             INSERT OR IGNORE INTO folders
                 SELECT f.transfer, substr(f.path, 1, instr(f.path, '/') - 1),
                 substr(f.destination, 1,
                        length(f.destination) - length(f.path) + instr(f.path, '/') - 1)
                 FROM files f JOIN transfers t ON t.id = f.transfer
                 WHERE t.recipient = '@computer' AND NOT f.complete AND instr(f.path, '/') > 0;
             ALTER TABLE transfers ADD COLUMN sender_unaware INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE files RENAME COLUMN reserved TO location;
             ALTER TABLE files DROP COLUMN destination;
             ALTER TABLE files ADD COLUMN problem TEXT;
             CREATE INDEX files_waiting ON files (transfer, idx)
                 WHERE received_bytes = size AND NOT complete AND problem IS NULL;",
        )?;
    }
    if version < 3 {
        tx.execute_batch(
            "ALTER TABLE transfers ADD COLUMN off_sender_list INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE transfers ADD COLUMN off_owner_list INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    tx.pragma_update(None, "user_version", VERSION)?;
    tx.commit()?;
    Ok(())
}

/// Drives made for Windows refuse some names on every system.
fn allows_any_name(folder: &Path) -> bool {
    let path = folder.join("any: name?");
    let allowed = File::create(&path).is_ok();
    let _ = fs::remove_file(path);
    allowed
}

const SELECT_TRANSFER: &str = "SELECT t.id, t.sender, t.recipient, t.label, t.created,
    COUNT(*), SUM(f.size), SUM(f.received_bytes), MIN(f.complete OR f.problem IS NOT NULL), COUNT(f.problem),
    (SELECT location FROM files WHERE transfer = t.id AND idx = 0 AND path = t.label),
    (SELECT path FROM folders WHERE transfer = t.id AND name = t.label),
    t.off_sender_list, t.off_owner_list
    FROM transfers t JOIN files f ON f.transfer = t.id";

fn read_transfer(r: &Row<'_>) -> rusqlite::Result<Transfer> {
    let recipient = Recipient::from_column(r.get(2)?);
    let complete: bool = r.get(8)?;
    // Only one file or folder gives its whole name to the label.
    let location: Option<String> = match recipient {
        Recipient::Computer if complete => r.get::<_, Option<String>>(10)?.or(r.get(11)?),
        _ => None,
    };
    let name = location.as_deref().map(Path::new).and_then(Path::file_name);
    Ok(Transfer {
        id: r.get(0)?,
        sender: r.get(1)?,
        recipient,
        saved_as: name.map(|name| name.to_string_lossy().into_owned()),
        label: r.get(3)?,
        created: r.get(4)?,
        files: r.get(5)?,
        size: r.get(6)?,
        received: r.get(7)?,
        complete,
        problems: r.get(9)?,
        off_sender_list: r.get(12)?,
        off_owner_list: r.get(13)?,
    })
}

fn fingerprint(sender: &str, recipient: &Recipient, files: &[FileMeta]) -> String {
    let mut hasher = blake3::Hasher::new();
    let mut field = |bytes: &[u8]| {
        hasher.update(&(bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    };
    field(sender.as_bytes());
    field(recipient.to_column().as_bytes());
    for file in files {
        field(file.path.as_bytes());
        field(&file.size.to_le_bytes());
        field(&file.modified.to_le_bytes());
    }
    hasher.finalize().to_hex().to_string()
}

/// What to call a set of files: the folder or file they came from, "and N more".
fn label(paths: &[String]) -> String {
    let mut tops: Vec<&str> = Vec::new();
    let mut more = 0usize;
    for path in paths {
        let top = path.split('/').next().unwrap_or(path);
        if tops.first() == Some(&top) || tops.last() == Some(&top) {
            continue;
        }
        if tops.is_empty() {
            tops.push(top);
        } else {
            tops.truncate(1);
            tops.push(top);
            more += 1;
        }
    }
    match more {
        0 => tops[0].to_string(),
        n => format!("{} and {n} more", tops[0]),
    }
}
