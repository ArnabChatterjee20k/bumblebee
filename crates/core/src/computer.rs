//! What belongs to this computer whichever folder it saves into: its settings and the devices
//! that are connected to it.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde::Serialize;

use crate::{Error, Result, Store, clean_device_name, secret};

/// Several bumblebees on one computer share it, each with its own save folder. So nothing read
/// from here may be kept for long: another one can change it.
pub struct Computer {
    db: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Opened with the link printed on this computer, so it may change settings.
    pub owner: bool,
    /// It connected while no PIN was asked for, so it only counts as long as that is so.
    #[serde(skip)]
    pub without_pin: bool,
}

impl Computer {
    /// Opens what is kept in `folder`, creating it if needed.
    pub fn open(folder: &Path) -> Result<Self> {
        fs::create_dir_all(folder)?;
        let path = folder.join("computer.db");
        // It holds the PIN and device sessions. SQLite gives its other files the same permissions.
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&path)?;
        let db = Connection::open(&path)?;
        update_tables(&db)?;
        Ok(Self { db: Mutex::new(db) })
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        // A panic while holding the lock cannot leave SQLite half-written.
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write<T>(&self, change: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T> {
        change(&mut self.db()).map_err(|error| match error.into() {
            Error::DiskFull => Error::SettingsDiskFull,
            error => error,
        })
    }

    /// Earlier versions kept the PIN and the devices in each save folder. Moves them here, so
    /// that nobody has to connect again.
    pub fn take_over(&self, store: &Store) -> Result<()> {
        let old = store.db();
        let mut settings = old.prepare("SELECT key, value FROM settings")?;
        let settings: Vec<(String, String)> = settings
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let mut devices = old.prepare("SELECT id, name, owner, 0, session FROM devices")?;
        let devices: Vec<(Device, String)> = devices
            .query_map([], |r| Ok((read_device(r)?, r.get(4)?)))?
            .collect::<Result<_, _>>()?;
        if devices.is_empty() && !settings.iter().any(|(key, _)| key == "pin") {
            return Ok(());
        }

        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // The first folder decides: its PIN stays, and so does who may change settings.
        let first: bool = tx.query_row("SELECT NOT EXISTS (SELECT 1 FROM settings)", [], |r| {
            r.get(0)
        })?;
        if first {
            for (key, value) in &settings {
                tx.execute("INSERT INTO settings VALUES (?1, ?2)", [key, value])?;
            }
        }
        for (device, session) in &devices {
            tx.execute(
                "INSERT OR IGNORE INTO devices (id, name, owner, session)
                 SELECT ?1, ?2, ?3, ?4 WHERE ?1 NOT IN (SELECT id FROM removed)",
                params![device.id, device.name, device.owner && first, session],
            )?;
        }
        tx.commit()?;
        // Only now, so that being cut off in between loses nothing. The id of the server stays:
        // it says which cookie a browser got for this folder.
        old.execute_batch("DELETE FROM devices; DELETE FROM settings WHERE key = 'pin'")?;
        Ok(())
    }

    // Settings

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        read_setting(&self.db(), key)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.write(|db| {
            db.execute(
                "INSERT INTO settings VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
                [key, value],
            )
        })?;
        Ok(())
    }

    /// The setting, or `value` from now on. Two programs that start together agree on one.
    pub fn setting_or(&self, key: &str, value: &str) -> Result<String> {
        self.write(|db| {
            db.execute(
                "INSERT OR IGNORE INTO settings VALUES (?1, ?2)",
                [key, value],
            )
        })?;
        self.setting(key)?.ok_or(Error::NotFound)
    }

    // Devices

    /// Adds a device and returns it with its session secret.
    pub fn add_device(
        &self,
        name: &str,
        owner: bool,
        without_pin: bool,
    ) -> Result<(Device, String)> {
        let device = Device {
            id: secret::id(),
            name: clean_device_name(name),
            owner,
            without_pin,
        };
        let session = secret::token();
        self.write(|db| {
            db.execute(
                "INSERT INTO devices (id, name, owner, session, without_pin)
             VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    device.id,
                    device.name,
                    owner,
                    secret::hash(&session),
                    without_pin
                ],
            )
        })?;
        Ok((device, session))
    }

    pub fn device_by_session(&self, session: &str) -> Result<Option<Device>> {
        Ok(self
            .db()
            .prepare_cached("SELECT id, name, owner, without_pin FROM devices WHERE session = ?1")?
            .query_row([secret::hash(session)], read_device)
            .optional()?)
    }

    pub fn devices(&self) -> Result<Vec<Device>> {
        let db = self.db();
        let mut query = db
            .prepare_cached("SELECT id, name, owner, without_pin FROM devices ORDER BY name, id")?;
        let devices = query
            .query_map([], read_device)?
            .collect::<Result<_, _>>()?;
        Ok(devices)
    }

    /// Returns the name as it was stored.
    pub fn rename_device(&self, id: &str, name: &str) -> Result<String> {
        let name = clean_device_name(name);
        self.write(|db| {
            db.execute(
                "UPDATE devices SET name = ?2 WHERE id = ?1",
                [id, name.as_str()],
            )
        })?;
        Ok(name)
    }

    pub fn make_owner(&self, id: &str) -> Result<()> {
        self.write(|db| {
            db.execute(
                "UPDATE devices SET owner = 1, without_pin = 0 WHERE id = ?1",
                [id],
            )
        })?;
        Ok(())
    }

    /// From now on the device counts also when a PIN is asked for.
    pub fn pin_entered(&self, id: &str) -> Result<()> {
        self.write(|db| db.execute("UPDATE devices SET without_pin = 0 WHERE id = ?1", [id]))?;
        Ok(())
    }

    /// Forgets a device. Each save folder still has its transfers, until `Store::forget_device`.
    pub fn remove_device(&self, id: &str) -> Result<()> {
        let known = self.write(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let known = tx.execute("DELETE FROM devices WHERE id = ?1", [id])? > 0;
            if known {
                tx.execute("INSERT INTO removed VALUES (?1)", [id])?;
            }
            tx.commit()?;
            Ok(known)
        })?;
        known.then_some(()).ok_or(Error::NotFound)
    }

    /// Those of `ids` that were removed, maybe by another bumblebee on this computer. A device
    /// that was never known here is not among them, so nothing is lost if this file is.
    pub fn removed(&self, ids: HashSet<String>) -> Result<Vec<String>> {
        let db = self.db();
        let mut query = db.prepare_cached("SELECT 1 FROM removed WHERE id = ?1")?;
        let mut removed = Vec::new();
        for id in ids {
            if query.exists([&id])? {
                removed.push(id);
            }
        }
        Ok(removed)
    }
}

fn read_setting(db: &Connection, key: &str) -> Result<Option<String>> {
    let mut query = db.prepare_cached("SELECT value FROM settings WHERE key = ?1")?;
    Ok(query.query_row([key], |r| r.get(0)).optional()?)
}

fn read_device(r: &Row<'_>) -> rusqlite::Result<Device> {
    Ok(Device {
        id: r.get(0)?,
        name: r.get(1)?,
        owner: r.get(2)?,
        without_pin: r.get(3)?,
    })
}

fn update_tables(db: &Connection) -> Result<()> {
    const VERSION: u32 = 2;
    let version = |db: &Connection| db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0));
    let found = version(db)?;
    if found > VERSION {
        return Err(Error::Invalid(
            "a newer version of bumblebee was used on this computer; update this one".into(),
        ));
    }
    if found == VERSION {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    // Asked again, because another program that started at the same time may have done it.
    let found = version(&tx)?;
    if found < 1 {
        tx.execute_batch(
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE devices (
                 id TEXT PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL,
                 session TEXT NOT NULL UNIQUE);
             CREATE TABLE removed (id TEXT PRIMARY KEY);",
        )?;
    }
    if found < 2 {
        // How the devices so far got in is not known. They are taken for having entered the PIN.
        tx.execute_batch("ALTER TABLE devices ADD COLUMN without_pin INTEGER NOT NULL DEFAULT 0")?;
    }
    tx.pragma_update(None, "user_version", VERSION)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_space_it_names_the_settings_and_not_the_save_folder() {
        let dir = tempfile::tempdir().unwrap();
        let computer = Computer::open(dir.path()).unwrap();
        // The file may not grow any more, as on a full disk.
        let full = "PRAGMA max_page_count = 1";
        let _: u32 = computer.db().query_row(full, [], |r| r.get(0)).unwrap();
        let long = "x".repeat(100_000);
        let results = [
            computer.set_setting("pin", &long),
            computer.setting_or("other", &long).map(drop),
            (0..1000).try_for_each(|_| computer.add_device("phone", false, false).map(drop)),
        ];
        for result in results {
            assert!(matches!(result, Err(Error::SettingsDiskFull)));
        }
    }
}
