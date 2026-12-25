//! Knows for which devices something is running, so that it ends when one is removed.

use std::collections::HashMap;
use std::future::pending;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tokio::sync::watch;

/// Nothing is ever sent. Those who wait are told by dropping the sender, which costs nothing while
/// a file goes out.
#[derive(Default)]
pub struct Ongoing(Mutex<HashMap<String, watch::Sender<()>>>);

impl Ongoing {
    fn all(&self) -> MutexGuard<'_, HashMap<String, watch::Sender<()>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Something runs for this device as long as the returned value is kept.
    pub fn begin(&self, device: &str) -> Ends {
        let mut all = self.all();
        all.retain(|_, running| running.receiver_count() > 0);
        let running = all.entry(device.to_string()).or_default();
        Ends(running.subscribe())
    }

    pub fn devices(&self) -> Vec<String> {
        self.all().keys().cloned().collect()
    }

    /// Ends everything that runs for this device.
    pub fn end(&self, device: &str) {
        self.all().remove(device);
    }
}

/// Tells when the device behind a request was removed.
#[derive(Clone)]
pub struct Ends(watch::Receiver<()>);

/// Resolves when the device was removed. Never without one.
pub async fn ended(ends: Option<Ends>) {
    match ends {
        Some(Ends(mut running)) => while running.changed().await.is_ok() {},
        None => pending().await,
    }
}

impl Ends {
    pub fn is_over(&self) -> bool {
        self.0.has_changed().is_err()
    }
}
