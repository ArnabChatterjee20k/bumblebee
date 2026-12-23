use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::chunk::{self, CHUNK_SIZE, Frame};
use crate::{Error, Result, paths, secret};

const STATE_DIR: &str = ".bumblebee";
const MAX_FILES: usize = 200_000;
/// For all files together, 8 TiB. What is remembered per chunk stays small up to here.
const MAX_CHUNKS: u64 = 1 << 20;

/// Files being received and sent, kept in one folder so an interrupted transfer can go on
/// after a restart. All methods block; call them off the async runtime.
pub struct Store {
    db: Mutex<Connection>,
    save_dir: PathBuf,
    state_dir: PathBuf,
    /// Shared by those who write parts of files, exclusive for whoever deletes them.
    /// Always taken before `db`.
    parts: RwLock<()>,
    _lock: File,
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

#[derive(Debug, Clone, Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Opened with the link printed on this computer, so it may change settings.
    pub owner: bool,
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
    pub complete: bool,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub index: u32,
    pub path: String,
    pub size: u64,
    pub complete: bool,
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

struct Incoming {
    size: u64,
    modified: i64,
    received: Vec<u8>,
    destination: PathBuf,
    /// The free name taken for the finished file, recorded before the file moves there.
    reserved: Option<PathBuf>,
    complete: bool,
    relayed: bool,
}

fn has(bitmap: &[u8], chunk: u32) -> bool {
    bitmap[chunk as usize / 8] & (1 << (chunk % 8)) != 0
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
        // It holds the PIN and device sessions.
        #[cfg(unix)]
        fs::set_permissions(
            &state_dir,
            std::os::unix::fs::PermissionsExt::from_mode(0o700),
        )?;
        let lock = File::create(state_dir.join("lock"))?;
        if lock.try_lock().is_err() {
            return Err(Error::AlreadyRunning(save_dir.display().to_string()));
        }
        let db = Connection::open(state_dir.join("state.db"))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.pragma_update(None, "foreign_keys", true)?;
        db.execute_batch(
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
                 PRIMARY KEY (transfer, idx)) WITHOUT ROWID;
             -- Files offered with `bumblebee send` belong to the run that offered them.
             DELETE FROM transfers WHERE sender IS NULL;",
        )?;
        let store = Self {
            db: Mutex::new(db),
            parts: RwLock::new(()),
            save_dir,
            state_dir,
            _lock: lock,
        };
        store.clean_up()?;
        Ok(store)
    }

    pub fn save_dir(&self) -> &Path {
        &self.save_dir
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        // A panic while holding the lock cannot leave SQLite half-written.
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    // Settings and devices

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db()
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO settings VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
            [key, value],
        )?;
        Ok(())
    }

    /// Adds a device and returns it with its session secret.
    pub fn add_device(&self, name: &str, owner: bool) -> Result<(Device, String)> {
        let device = Device {
            id: secret::id(),
            name: clean_device_name(name),
            owner,
        };
        let session = secret::token();
        self.db().execute(
            "INSERT INTO devices (id, name, owner, session) VALUES (?1, ?2, ?3, ?4)",
            params![device.id, device.name, owner, secret::hash(&session)],
        )?;
        Ok((device, session))
    }

    pub fn device_by_session(&self, session: &str) -> Result<Option<Device>> {
        Ok(self
            .db()
            .query_row(
                "SELECT id, name, owner FROM devices WHERE session = ?1",
                [secret::hash(session)],
                read_device,
            )
            .optional()?)
    }

    pub fn devices(&self) -> Result<Vec<Device>> {
        let db = self.db();
        let mut query =
            db.prepare_cached("SELECT id, name, owner FROM devices ORDER BY name, id")?;
        let devices = query
            .query_map([], read_device)?
            .collect::<Result<_, _>>()?;
        Ok(devices)
    }

    /// Returns the name as it was stored.
    pub fn rename_device(&self, id: &str, name: &str) -> Result<String> {
        let name = clean_device_name(name);
        self.db().execute(
            "UPDATE devices SET name = ?2 WHERE id = ?1",
            [id, name.as_str()],
        )?;
        Ok(name)
    }

    pub fn make_owner(&self, id: &str) -> Result<()> {
        self.db()
            .execute("UPDATE devices SET owner = 1 WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Forgets a device along with everything it sent or was waiting for.
    pub fn remove_device(&self, id: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        if tx.execute("DELETE FROM devices WHERE id = ?1", [id])? == 0 {
            return Err(Error::NotFound);
        }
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
            "SELECT idx, path, size, complete FROM files WHERE transfer = ?1 ORDER BY idx",
        )?;
        let files = query
            .query_map([transfer], |r| {
                Ok(FileEntry {
                    index: r.get(0)?,
                    path: r.get(1)?,
                    size: r.get(2)?,
                    complete: r.get(3)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(files)
    }

    /// Finished files of a transfer that other devices can download.
    pub fn downloads(&self, transfer: &str, index: Option<u32>) -> Result<Vec<TransferFile>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT idx, path, size, modified, COALESCE(reserved, destination) FROM files
             WHERE transfer = ?1 AND complete AND (?2 IS NULL OR idx = ?2) ORDER BY idx",
        )?;
        let files = query
            .query_map(params![transfer, index], |r| {
                Ok(TransferFile {
                    index: r.get(0)?,
                    path: r.get(1)?,
                    size: r.get(2)?,
                    modified: r.get(3)?,
                    location: r.get::<_, String>(4)?.into(),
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
            .map(|f| paths::clean(&f.path, cfg!(windows)))
            .collect::<Result<Vec<_>>>()?;
        let fingerprint = fingerprint(sender, recipient, files);
        let id = self
            .find_or_insert(sender, recipient, files, &cleaned, &fingerprint)
            .map_err(|e| self.explain(e))?;
        self.finish_leftovers(&id)?;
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
            return Ok(id);
        }

        let id = secret::id();
        let incoming = self.incoming_dir(&id);
        fs::create_dir(&incoming)?;
        let created = self.insert(&mut db, &id, sender, recipient, files, cleaned, fingerprint);
        if let Err(error) = created {
            let _ = fs::remove_dir_all(&incoming);
            return Err(error);
        }
        Ok(id)
    }

    #[allow(clippy::too_many_arguments)]
    fn insert(
        &self,
        db: &mut Connection,
        id: &str,
        sender: &str,
        recipient: &Recipient,
        files: &[FileMeta],
        cleaned: &[String],
        fingerprint: &str,
    ) -> Result<()> {
        // Each folder gets a free name once, so its files stay together.
        let mut folders: HashMap<&str, PathBuf> = HashMap::new();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO transfers VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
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
                "INSERT INTO files (transfer, idx, path, size, modified, received, destination)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for (index, (file, path)) in files.iter().zip(cleaned).enumerate() {
                let destination = match (recipient, path.split_once('/')) {
                    (Recipient::Computer, Some((folder, rest))) => {
                        if !folders.contains_key(folder) {
                            folders
                                .insert(folder, paths::reserve_dir(&self.save_dir.join(folder))?);
                        }
                        folders[folder].join(rest)
                    }
                    (Recipient::Computer, None) => self.save_dir.join(path),
                    _ => self.part_path(id, index as u32),
                };
                let bitmap = vec![0u8; chunk::count(file.size).div_ceil(8) as usize];
                insert.execute(params![
                    id,
                    index,
                    path,
                    file.size,
                    file.modified,
                    bitmap,
                    path_text(&destination)?
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Finishes files that have all their data but were never moved into place: empty files,
    /// and files whose last step was cut off by a crash or an error.
    fn finish_leftovers(&self, transfer: &str) -> Result<()> {
        let db = self.db();
        let waiting: Vec<u32> = db
            .prepare_cached(
                "SELECT idx FROM files WHERE transfer = ?1 AND NOT complete AND received_bytes = size",
            )?
            .query_map([transfer], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for index in waiting {
            self.finish_file(&db, transfer, index)?;
        }
        self.clear_incoming_if_done(&db, transfer)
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
                "INSERT INTO transfers VALUES (?1, NULL, ?2, ?3, '', ?4)",
                params![id, Recipient::Everyone.to_column(), label(&names), now()],
            )?;
            for (index, (path, size, modified, location)) in found.iter().enumerate() {
                tx.execute(
                    "INSERT INTO files VALUES (?1, ?2, ?3, ?4, ?5, x'', ?4, ?6, NULL, 1)",
                    params![id, index, path, size, modified, location],
                )?;
            }
            tx.commit()?;
        }
        Ok((self.transfer(&id)?, skipped))
    }

    /// Chunks still to be sent, per unfinished file.
    pub fn missing(&self, transfer: &str) -> Result<Vec<(u32, Vec<u32>)>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT idx, size, received FROM files WHERE transfer = ?1 AND NOT complete ORDER BY idx",
        )?;
        let files = query
            .query_map([transfer], |r| {
                let (index, size, bitmap): (u32, u64, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                let chunks = (0..chunk::count(size) as u32)
                    .filter(|&c| !has(&bitmap, c))
                    .collect();
                Ok((index, chunks))
            })?
            .collect::<Result<_, _>>()?;
        Ok(files)
    }

    /// Stores chunks. Sending a chunk twice is harmless, so senders can simply retry.
    pub fn receive(&self, transfer: &str, frames: &[Frame<'_>]) -> Result<()> {
        self.store_chunks(transfer, frames)
            .map_err(|e| self.explain(e))
    }

    fn store_chunks(&self, transfer: &str, frames: &[Frame<'_>]) -> Result<()> {
        if !frames.iter().all(Frame::is_intact) {
            return Err(Error::ChecksumMismatch);
        }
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
        for frame in frames {
            let file = &files[&frame.file];
            if chunk::len(file.size, frame.chunk) != Some(frame.data.len() as u64) {
                return Err(Error::Invalid("the chunk does not fit the file".into()));
            }
            if file.complete || has(&file.received, frame.chunk) {
                continue;
            }
            if let Err(error) = self.write_part(transfer, frame) {
                // The same chunk may have arrived twice and the other copy finished the transfer.
                if error.kind() == ErrorKind::NotFound
                    && incoming(&self.db(), transfer, frame.file)?.complete
                {
                    continue;
                }
                return Err(error.into());
            }
        }

        let mut db = self.db();
        let tx = db.transaction()?;
        let mut touched: Vec<u32> = Vec::new();
        for frame in frames {
            let mut file = incoming(&tx, transfer, frame.file)?;
            if file.complete {
                continue;
            }
            if !has(&file.received, frame.chunk) {
                file.received[frame.chunk as usize / 8] |= 1 << (frame.chunk % 8);
                tx.prepare_cached(
                    "UPDATE files SET received = ?3, received_bytes = received_bytes + ?4
                     WHERE transfer = ?1 AND idx = ?2",
                )?
                .execute(params![
                    transfer,
                    frame.file,
                    file.received,
                    frame.data.len()
                ])?;
            }
            if !touched.contains(&frame.file) {
                touched.push(frame.file);
            }
        }
        tx.commit()?;
        let mut finished = false;
        for index in touched {
            let full: bool = db
                .prepare_cached(
                    "SELECT received_bytes = size FROM files WHERE transfer = ?1 AND idx = ?2",
                )?
                .query_row(params![transfer, index], |r| r.get(0))?;
            if full {
                self.finish_file(&db, transfer, index)?;
                finished = true;
            }
        }
        if finished {
            self.clear_incoming_if_done(&db, transfer)?;
        }
        Ok(())
    }

    /// Without the save folder everything fails in some way; say that instead.
    fn explain(&self, error: Error) -> Error {
        let is_storage = matches!(error, Error::Io(_) | Error::Database(_));
        if !is_storage || self.state_dir.join("incoming").is_dir() {
            return error;
        }
        let name = self
            .save_dir
            .file_name()
            .unwrap_or(self.save_dir.as_os_str());
        Error::SaveFolderMissing(name.to_string_lossy().into_owned())
    }

    fn write_part(&self, transfer: &str, frame: &Frame<'_>) -> std::io::Result<()> {
        let mut part = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.part_path(transfer, frame.file))?;
        part.seek(SeekFrom::Start(u64::from(frame.chunk) * CHUNK_SIZE))?;
        part.write_all(frame.data)
    }

    /// Moves a file that has all its data to its final place. Safe to repeat after a crash at
    /// any step, because the final name is recorded before the move.
    fn finish_file(&self, db: &Connection, transfer: &str, index: u32) -> Result<()> {
        let file = incoming(db, transfer, index)?;
        let part = self.part_path(transfer, index);
        if file.size == 0 {
            File::create(&part)?;
        }
        if !file.relayed {
            let target = match file.reserved {
                Some(target) => target,
                None => {
                    if let Some(parent) = file.destination.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    let target = paths::reserve_file(&file.destination)?;
                    db.execute(
                        "UPDATE files SET reserved = ?3 WHERE transfer = ?1 AND idx = ?2",
                        params![transfer, index, path_text(&target)?],
                    )?;
                    target
                }
            };
            if part.exists() {
                if file.modified > 0 {
                    let modified = UNIX_EPOCH + Duration::from_millis(file.modified as u64);
                    // Only the date is lost if the file system refuses it.
                    let _ = OpenOptions::new()
                        .write(true)
                        .open(&part)
                        .and_then(|f| f.set_modified(modified));
                }
                fs::rename(&part, &target)?;
            } else if !target.exists() {
                return Err(Error::Io(ErrorKind::NotFound.into()));
            }
        }
        db.prepare_cached("UPDATE files SET complete = 1 WHERE transfer = ?1 AND idx = ?2")?
            .execute(params![transfer, index])?;
        Ok(())
    }

    fn clear_incoming_if_done(&self, db: &Connection, transfer: &str) -> Result<()> {
        let keep: bool = db.query_row(
            "SELECT t.recipient <> '@computer' OR EXISTS
             (SELECT 1 FROM files f WHERE f.transfer = t.id AND NOT f.complete)
             FROM transfers t WHERE t.id = ?1",
            [transfer],
            |r| r.get(0),
        )?;
        if !keep {
            let _ = fs::remove_dir_all(self.incoming_dir(transfer));
        }
        Ok(())
    }

    /// Forgets a transfer and deletes the copies bumblebee made for it. Files already saved on
    /// this computer, and files offered from it, are left alone.
    pub fn remove_transfer(&self, id: &str) -> Result<()> {
        let removed = {
            let mut db = self.db();
            let tx = db.transaction()?;
            let removed = forget_transfers(&tx, "id = ?1", id)?;
            tx.commit()?;
            removed
        };
        if removed.is_empty() {
            return Err(Error::NotFound);
        }
        self.delete_data(&removed);
        Ok(())
    }

    /// The transfers are gone from the records by now, so an error here is not worth reporting:
    /// the next start deletes what is left.
    fn delete_data(&self, removed: &[String]) {
        // Whoever is still writing for them finishes first, and nobody starts again.
        drop(self.parts.write());
        for id in removed {
            let _ = fs::remove_dir_all(self.incoming_dir(id));
        }
    }

    /// Deletes data the last run left behind, of transfers that are gone or done.
    fn clean_up(&self) -> Result<()> {
        let needed: HashSet<String> = {
            let db = self.db();
            let mut query = db.prepare(
                "SELECT id FROM transfers WHERE recipient <> '@computer'
                 UNION SELECT transfer FROM files WHERE NOT complete",
            )?;
            let ids = query.query_map([], |r| r.get(0))?;
            ids.collect::<Result<_, _>>()?
        };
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
        Ok(())
    }

    fn incoming_dir(&self, transfer: &str) -> PathBuf {
        self.state_dir.join("incoming").join(transfer)
    }

    fn part_path(&self, transfer: &str, index: u32) -> PathBuf {
        self.incoming_dir(transfer).join(index.to_string())
    }
}

/// Returns the ids of the transfers it deleted from the database.
fn forget_transfers(tx: &Connection, which: &str, id: &str) -> Result<Vec<String>> {
    let mut query = tx.prepare(&format!("DELETE FROM transfers WHERE {which} RETURNING id"))?;
    let ids = query.query_map([id], |r| r.get(0))?;
    Ok(ids.collect::<Result<_, _>>()?)
}

const SELECT_TRANSFER: &str = "SELECT t.id, t.sender, t.recipient, t.label, t.created,
    COUNT(*), SUM(f.size), SUM(f.received_bytes), MIN(f.complete)
    FROM transfers t JOIN files f ON f.transfer = t.id";

fn read_transfer(r: &Row<'_>) -> rusqlite::Result<Transfer> {
    Ok(Transfer {
        id: r.get(0)?,
        sender: r.get(1)?,
        recipient: Recipient::from_column(r.get(2)?),
        label: r.get(3)?,
        created: r.get(4)?,
        files: r.get(5)?,
        size: r.get(6)?,
        received: r.get(7)?,
        complete: r.get(8)?,
    })
}

fn read_device(r: &Row<'_>) -> rusqlite::Result<Device> {
    Ok(Device {
        id: r.get(0)?,
        name: r.get(1)?,
        owner: r.get(2)?,
    })
}

fn incoming(db: &Connection, transfer: &str, index: u32) -> Result<Incoming> {
    db.prepare_cached(
        "SELECT f.size, f.modified, f.received, f.destination, f.reserved, f.complete,
         t.recipient <> '@computer' FROM files f JOIN transfers t ON t.id = f.transfer
         WHERE f.transfer = ?1 AND f.idx = ?2",
    )?
    .query_row(params![transfer, index], |r| {
        Ok(Incoming {
            size: r.get(0)?,
            modified: r.get(1)?,
            received: r.get(2)?,
            destination: r.get::<_, String>(3)?.into(),
            reserved: r.get::<_, Option<String>>(4)?.map(Into::into),
            complete: r.get(5)?,
            relayed: r.get(6)?,
        })
    })
    .optional()?
    .ok_or(Error::NotFound)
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
