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
    #[error("bumblebee is already running for {0}")]
    AlreadyRunning(String),
    #[error("file error: {0}")]
    Io(io::Error),
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Error::DiskFull,
            _ => Error::Io(error),
        }
    }
}
