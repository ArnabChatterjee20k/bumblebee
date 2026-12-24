//! Knows which transfers are being sent right now, so that others see when one stands still.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Longer than the gaps between two requests of a sender that goes on, and between two pieces of
/// one on slow Wi-Fi.
const GAP: Duration = Duration::from_secs(5);

static START: LazyLock<Instant> = LazyLock::new(Instant::now);

/// When the last piece of a transfer arrived. Cheap, because it is noted for every piece.
#[derive(Clone, Default)]
pub struct LastPiece(Arc<AtomicU64>);

impl LastPiece {
    pub fn note(&self) {
        let now = START.elapsed().as_millis() as u64;
        self.0.store(now, Ordering::Relaxed);
    }

    fn is_recent(&self) -> bool {
        let last = Duration::from_millis(self.0.load(Ordering::Relaxed));
        START.elapsed().saturating_sub(last) < GAP
    }
}

/// The device that sends, and the transfer it names. Only the pair counts, because anyone could
/// name the transfer of someone else.
type Key = (String, String);

#[derive(Default)]
pub struct Arriving(Mutex<HashMap<Key, LastPiece>>);

impl Arriving {
    fn all(&self) -> MutexGuard<'_, HashMap<Key, LastPiece>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Something of this transfer arrives now. More of it is noted on the returned value.
    pub fn begin(&self, sender: &str, transfer: &str) -> LastPiece {
        let mut all = self.all();
        // One that is still in use elsewhere may go on after a longer gap.
        all.retain(|_, last| last.is_recent() || Arc::strong_count(&last.0) > 1);
        let key = (sender.to_string(), transfer.to_string());
        let last = all.entry(key).or_default().clone();
        last.note();
        last
    }

    pub fn is_sending(&self, sender: &str, transfer: &str) -> bool {
        let key = (sender.to_string(), transfer.to_string());
        self.all().get(&key).is_some_and(LastPiece::is_recent)
    }

    /// A browser that sends a lot at once has no connection left to ask for anything.
    pub fn is_sending_anything(&self, sender: &str) -> bool {
        let all = self.all();
        all.iter()
            .any(|((from, _), last)| from == sender && last.is_recent())
    }
}
