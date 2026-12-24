//! Chunked, resumable file storage behind bumblebee.
//!
//! Nothing in here knows about HTTP, so another front end (an Android app, for example)
//! can reuse it as is.

pub mod chunk;
mod computer;
mod error;
pub mod paths;
pub mod secret;
mod store;

pub use computer::{Computer, Device};
pub use error::{Error, Result};
pub use store::{FileEntry, FileMeta, Recipient, Store, Transfer, TransferFile, clean_device_name};
