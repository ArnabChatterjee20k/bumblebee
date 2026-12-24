use std::io;

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("not found")]
    NotFound,
    #[error("{0}")]
    Invalid(String),
    #[error("the data for this chunk is damaged; send it again")]
    ChecksumMismatch,
    #[error("the disk is full")]
    DiskFull,
    /// Often another disk than the one with the save folder.
    #[error("The disk with bumblebee’s settings is full. Free some space on the computer.")]
    SettingsDiskFull,
    /// The name of the folder, not its whole path, because other devices see this.
    #[error("The save folder “{0}” can’t be reached. If it is on a drive, connect it again.")]
    SaveFolderMissing(String),
    #[error("The computer can’t save into its folder. Check there that bumblebee may write to it.")]
    SaveFolderLocked,
    #[error("bumblebee is already running for {0}")]
    AlreadyRunning(String),
    #[error("file error: {0}")]
    Io(io::Error),
    #[error("database error: {0}")]
    Database(rusqlite::Error),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Error::DiskFull,
            _ => Error::Io(error),
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DiskFull) => Error::DiskFull,
            _ => Error::Database(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_database_without_space_means_the_disk_is_full() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (data BLOB); PRAGMA max_page_count = 3;")
            .unwrap();
        let error = db
            .execute("INSERT INTO t VALUES (zeroblob(100000))", [])
            .unwrap_err();
        assert!(matches!(error.into(), Error::DiskFull));
    }
}
