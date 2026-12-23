//! Chunked, resumable file storage behind bumblebee.
//!
//! Nothing in here knows about HTTP, so another front end (an Android app, for example)
//! can reuse it as is.

pub mod chunk;
mod error;
pub mod paths;
pub mod secret;
mod store;

pub use error::{Error, Result};
pub use store::{
    Device, FileEntry, FileMeta, Recipient, Store, Transfer, TransferFile, clean_device_name,
};
