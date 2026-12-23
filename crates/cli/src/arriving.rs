//! Knows which transfers are being sent right now, so that others see when one stands still.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Longer than the gaps between the requests of a sender that goes on.
const GAP: Duration = Duration::from_secs(5);

/// The device that sends, and the transfer it names. Only the pair counts, because anyone could
/// name the transfer of someone else.
type Key = (String, String);

struct Requests {
    running: usize,
    last: Instant,
}

impl Requests {
    fn is_recent(&self) -> bool {
        self.running > 0 || self.last.elapsed() < GAP
    }
}

#[derive(Default)]
pub struct Arriving(Mutex<HashMap<Key, Requests>>);

impl Arriving {
    fn requests(&self) -> MutexGuard<'_, HashMap<Key, Requests>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Counts a request until the returned value is dropped, also when the connection breaks.
    pub fn begin(self: &Arc<Self>, sender: &str, transfer: &str) -> Running {
        let key = (sender.to_string(), transfer.to_string());
        let mut all = self.requests();
        all.retain(|_, requests| requests.is_recent());
        let requests = all.entry(key.clone()).or_insert(Requests {
            running: 0,
            last: Instant::now(),
        });
        requests.running += 1;
        Running {
            arriving: self.clone(),
            key,
        }
    }

    pub fn is_sending(&self, sender: &str, transfer: &str) -> bool {
        let key = (sender.to_string(), transfer.to_string());
        self.requests().get(&key).is_some_and(Requests::is_recent)
    }
}

pub struct Running {
    arriving: Arc<Arriving>,
    key: Key,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(requests) = self.arriving.requests().get_mut(&self.key) {
            requests.running -= 1;
            requests.last = Instant::now();
        }
    }
}
