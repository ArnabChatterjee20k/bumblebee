//! The HTTP side of docs/protocol.md.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path as FilePath, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Path, Request, State,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router, middleware};
use bumblebee_core::chunk::{self, CHUNK_SIZE};
use bumblebee_core::{Computer, Device, Error, FileMeta, Recipient, Store, Transfer, secret};
use qrcode::render::svg;
use qrcode::{EcLevel, QrCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;
use tokio_stream::StreamExt;

use crate::arriving::{Arriving, LastPiece};
use crate::auth::{self, Access, Attempts};
use crate::discovery::Discovery;
use crate::download::{Coverage, Download, Sent};
use crate::error::{ApiError, Trouble};
use crate::event::{self, Event, tidy};
use crate::introductions::Introductions;
use crate::ongoing::{Ends, Ongoing, ended};
use crate::zip::{Zip, ZipReader};
use crate::{network, reachable, web};

const ONLINE: Duration = Duration::from_secs(10);
/// How often to look for what another bumblebee on this computer changed.
const LOOK_AT_OTHERS: Duration = Duration::from_secs(5);
/// How often to look whether another one removed a device for which something runs here.
const LOOK_FOR_REMOVED: Duration = Duration::from_secs(1);
/// How often to look whether the save folder is still there.
const LOOK_FOR_FOLDER: Duration = Duration::from_secs(3);
/// An upload that got nothing for this long is not waited for. A locked phone may still go on.
const QUIET: Duration = Duration::from_secs(60);
const MAX_CHUNKS_BODY: usize = 9 * 1024 * 1024;
/// For everything else. The longest that a page sends is a name, a PIN and the secret of a link.
const MAX_SMALL_BODY: usize = 16 * 1024;
/// Holds the list of 200,000 files with long names.
const MAX_LIST_BODY: usize = 64 * 1024 * 1024;
/// How long to wait before trying to save files again that could not be saved. It doubles each
/// time that nothing changed.
const FIRST_RETRY: Duration = Duration::from_secs(5);
const LAST_RETRY: Duration = Duration::from_secs(5 * 60);
/// A device that sends nothing for this long in the middle of a request is gone.
static MAX_PAUSE: LazyLock<Duration> = LazyLock::new(|| {
    // Only for tests, which can't wait that long.
    let given = std::env::var("BUMBLEBEE_MAX_PAUSE_SECONDS");
    Duration::from_secs(given.ok().and_then(|s| s.parse().ok()).unwrap_or(60))
});
/// A download from which nothing was taken for this long stands still. Slow Wi-Fi needs a while for
/// what the system holds ready.
static STANDS_STILL: LazyLock<Duration> = LazyLock::new(|| *MAX_PAUSE * 2);
/// "off" when the PIN is turned off.
const PIN_SETTING: &str = "pin";
const SERVER_ID_SETTING: &str = "server-id";
const PIN_OFF: &str = "off";

/// How new devices are asked to prove themselves during this run.
#[derive(Clone)]
pub enum PinChoice {
    /// The one this computer always has.
    Kept,
    Given(String),
    Off,
}

pub struct Options {
    pub name: String,
    pub port: u16,
    pub pin: PinChoice,
    pub tls: bool,
    pub discovery: Option<Discovery>,
}

/// How other devices, and the browser on this computer, get in.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Invitation {
    /// Whoever opens this may change settings.
    pub owner_link: String,
    pub join_link: String,
    pub pin: Option<String>,
}

/// Files this computer offers to every device.
#[derive(Clone, Serialize, Deserialize)]
pub struct Offer {
    pub id: String,
    pub label: String,
    pub files: u64,
    /// Paths that cannot be offered, and why.
    pub skipped: Vec<String>,
}

impl fmt::Display for Offer {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{} ({})", self.label, count(self.files))
    }
}

fn count(files: u64) -> String {
    match files {
        1 => "1 file".to_string(),
        files => format!("{files} files"),
    }
}

fn current_pin(computer: &Computer, choice: &PinChoice) -> bumblebee_core::Result<Option<String>> {
    Ok(match choice {
        PinChoice::Off => None,
        PinChoice::Given(pin) => Some(pin.clone()),
        PinChoice::Kept => {
            let kept = computer.setting(PIN_SETTING)?;
            kept.filter(|pin| pin != PIN_OFF)
        }
    })
}

/// Offers files or folders from this computer until the store is opened again.
pub fn offer(store: &Store, paths: &[PathBuf]) -> bumblebee_core::Result<Offer> {
    let (transfer, skipped) = store.offer(paths)?;
    Ok(Offer {
        id: transfer.id,
        label: transfer.label,
        files: transfer.files,
        skipped,
    })
}

pub struct Server {
    /// The names this computer's session cookies may have. New ones get the last.
    session_cookies: Vec<String>,
    options: Options,
    store: Store,
    computer: Computer,
    access: Mutex<Access>,
    owner_token: String,
    wrong_pins: Attempts,
    reachable_questions: Attempts,
    last_seen: Mutex<HashMap<String, Instant>>,
    arriving: Arriving,
    ongoing: Ongoing,
    /// When each upload began or last got something, in this run.
    last_received: Mutex<HashMap<String, Instant>>,
    /// Zips being downloaded, with the checksums worked out so far.
    zips: Mutex<HashMap<String, Arc<Zip>>>,
    /// What each device began to download during this run.
    downloads: Mutex<HashMap<DownloadKey, Downloaded>>,
    /// What each device has downloaded completely in this run, by transfer and device.
    downloaded: Mutex<HashMap<String, HashMap<String, HashSet<Part>>>>,
    /// Every download holds a copy, and everything that may announce an arrival, until that is done.
    running: Arc<()>,
    /// Transfers that arrived during this run. Each is announced once.
    arrived: Mutex<HashSet<String>>,
    events: broadcast::Sender<Event>,
    /// The last trouble that was announced.
    told: Mutex<Option<(Instant, String)>>,
    introductions: Arc<Introductions>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct DownloadKey {
    transfer: String,
    device: String,
    part: Part,
    /// Changes with the contents.
    etag: String,
}

struct Downloaded {
    /// Every open request for it holds a copy.
    requests: Arc<()>,
    /// When something was last sent, or still being read here.
    moved: Instant,
    /// Empty again when the device has all of it, because it may ask for it once more.
    parts: Coverage,
    /// It had all of it at least once.
    complete: bool,
    by: String,
    what: String,
}

/// What of a transfer is downloaded at once.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Part {
    /// The zip.
    All,
    File(u32),
}

type Result<T, E = ApiError> = std::result::Result<T, E>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Who asks. It comes from one look at the PIN, which may change at any moment.
struct Caller {
    pin: Option<String>,
    join: String,
    known: Option<Device>,
    /// Otherwise it has to enter the PIN first, also when it is known.
    connected: bool,
}

/// Whether a known device may do anything. One that connected without a PIN may not while there
/// is one.
fn counts(device: &Device, pin: Option<&str>) -> bool {
    !device.without_pin || pin.is_none()
}

impl Server {
    pub fn new(
        store: Store,
        computer: Computer,
        mut options: Options,
    ) -> anyhow::Result<Arc<Self>> {
        let choice = std::mem::replace(&mut options.pin, PinChoice::Kept);
        computer.setting_or(PIN_SETTING, &secret::pin())?;
        let pin = current_pin(&computer, &choice)?;
        let server_id = computer.setting_or(SERVER_ID_SETTING, &secret::id())?;
        // A browser that was connected to several folders has a cookie for each, and its
        // transfers here belong to the one for this folder.
        let session_cookies = store.earlier_server_id()?.into_iter().chain([server_id]);
        let server = Arc::new(Self {
            session_cookies: session_cookies
                .map(|id| auth::cookie_name(&id, options.tls))
                .collect(),
            options,
            store,
            computer,
            access: Mutex::new(Access::new(choice, pin)),
            owner_token: auth::link_token(),
            wrong_pins: Attempts::new(5, 30),
            reachable_questions: Attempts::new(10, 30),
            last_seen: Mutex::default(),
            arriving: Arriving::default(),
            ongoing: Ongoing::default(),
            last_received: Mutex::default(),
            zips: Mutex::default(),
            downloads: Mutex::default(),
            downloaded: Mutex::default(),
            running: Arc::default(),
            arrived: Mutex::default(),
            events: broadcast::Sender::new(1024),
            told: Mutex::default(),
            introductions: Introductions::new(true),
        });
        tokio::spawn(follow_others(Arc::downgrade(&server)));
        tokio::spawn(end_for_removed(Arc::downgrade(&server)));
        tokio::spawn(retry_problems(Arc::downgrade(&server)));
        let watched = Arc::downgrade(&server);
        // A drive on the network can keep whoever looks at it waiting.
        std::thread::spawn(move || watch_save_folder(&watched));
        Ok(server)
    }

    /// The PIN for new devices, and the secret of the link that goes with it. Looked up each time,
    /// because another bumblebee on this computer may have changed the PIN. That ends the link
    /// here too.
    fn access(&self) -> bumblebee_core::Result<(Option<String>, String)> {
        let mut access = lock(&self.access);
        let pin = current_pin(&self.computer, &access.choice)?;
        if pin != access.pin {
            *access = Access::new(access.choice.clone(), pin);
            self.announce(Event::InvitationChanged);
        }
        Ok((access.pin.clone(), access.join.clone()))
    }

    /// Whether a device was removed, here or by another bumblebee.
    fn was_removed(&self, device: &str) -> bool {
        let removed = self.computer.removed([device.to_string()].into());
        removed.is_ok_and(|removed| !removed.is_empty())
    }

    /// Lets go of what belongs to devices that were removed, here or by another bumblebee.
    fn forget_removed(&self) -> bumblebee_core::Result<()> {
        for id in self.computer.removed(self.store.device_ids()?)? {
            self.store.forget_device(&id)?;
        }
        self.leave_out_those_without_pin()
    }

    /// Ends what still runs for devices that were removed, here or by another bumblebee.
    fn end_for_removed(&self) -> bumblebee_core::Result<()> {
        let mut busy: HashSet<String> = self.ongoing.devices().into_iter().collect();
        busy.extend(self.introductions.devices());
        for id in self.computer.removed(busy)? {
            self.let_go(&id);
        }
        Ok(())
    }

    /// Ends everything that runs for a device that was removed. Its session is gone already, so it
    /// can't begin anything new.
    fn let_go(&self, device: &str) {
        self.ongoing.end(device);
        self.introductions.remove_device(device);
        lock(&self.last_seen).remove(device);
        lock(&self.downloads).retain(|key, _| key.device != device);
        for devices in lock(&self.downloaded).values_mut() {
            devices.remove(device);
        }
    }

    /// Ends the introductions that were open when the PIN was turned on.
    fn leave_out_those_without_pin(&self) -> bumblebee_core::Result<()> {
        let (pin, _) = self.access()?;
        for device in self.computer.devices()? {
            if !counts(&device, pin.as_deref()) {
                self.introductions.remove_device(&device.id);
            }
        }
        Ok(())
    }

    /// Tells other computers this one is going away.
    pub fn leave_network(&self) {
        if let Some(discovery) = &self.options.discovery {
            discovery.stop();
        }
    }

    fn origin(&self, address: IpAddr) -> String {
        let scheme = if self.options.tls { "https" } else { "http" };
        format!("{scheme}://{address}:{}", self.options.port)
    }

    pub fn is_encrypted(&self) -> bool {
        self.options.tls
    }

    pub fn invitation(&self) -> bumblebee_core::Result<Invitation> {
        let origin = self.origin([127, 0, 0, 1].into());
        let (pin, join) = self.access()?;
        Ok(Invitation {
            owner_link: format!("{origin}/#owner={}", self.owner_token),
            join_link: self.join_links(&join).swap_remove(0),
            pin,
        })
    }

    /// What happens from now on.
    pub fn events(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    fn announce(&self, event: Event) {
        // Nobody may be listening.
        let _ = self.events.send(event);
    }

    /// Says in the terminal what has to be fixed here, but not again and again while devices keep
    /// trying, or a drive comes and goes. False when it was said a moment ago.
    fn tell(&self, trouble: &str) -> bool {
        let mut told = lock(&self.told);
        let known = told
            .as_ref()
            .is_some_and(|(at, known)| known == trouble && at.elapsed() < Duration::from_secs(60));
        if !known {
            self.announce(Event::Trouble(trouble.to_string()));
            *told = Some((Instant::now(), trouble.to_string()));
        }
        !known
    }

    /// Offers files for another run of bumblebee.
    pub fn offer(&self, paths: &[PathBuf]) -> bumblebee_core::Result<Offer> {
        let offer = offer(&self.store, paths)?;
        self.announce(Event::Offered {
            what: offer.to_string(),
        });
        Ok(offer)
    }

    /// Stops offering files. Running downloads go on.
    pub fn withdraw(&self, offer: &Offer) {
        // Someone may have removed it on the page already, which was announced then.
        if self.remove_transfer(&offer.id).is_ok() {
            self.announce(Event::Withdrawn {
                what: offer.to_string(),
            });
        }
    }

    /// Whether no transfer is running and everything in `events` has been read.
    pub fn is_finished(&self, events: &broadcast::Receiver<Event>) -> bool {
        // In this order: what was announced before a transfer stopped running is waiting by now.
        !self.is_busy() && events.is_empty()
    }

    /// Whether a device is downloading, or in the middle of sending something. A transfer counts until
    /// it has been announced.
    pub fn is_busy(&self) -> bool {
        // That its sender was seen says nothing: an open page always asks for news.
        let is_arriving = |id: &str| {
            let last = lock(&self.last_received).get(id).copied();
            last.is_some_and(|at| at.elapsed() < QUIET)
        };
        let transfers = self.store.transfers().unwrap_or_default();
        // The count comes last: an upload that is complete by now still holds its copy.
        transfers.iter().any(|t| !t.complete && is_arriving(&t.id))
            || Arc::strong_count(&self.running) > 1
    }

    /// What devices began to send or to download during this run and is not complete, in words.
    pub fn unfinished(&self) -> Vec<String> {
        let mut lines = self.unfinished_uploads().unwrap_or_else(|_| {
            let arrived = lock(&self.arrived);
            let all_arrived = lock(&self.last_received).keys().all(|id| arrived.contains(id));
            match all_arrived {
                true => Vec::new(),
                false => vec![
                    "The save folder can't be read, so some files that were sent to this computer may not be complete".to_string(),
                ],
            }
        });
        let downloads = lock(&self.downloads);
        let mut stopped: Vec<String> = downloads
            .iter()
            .filter(|(key, download)| !download.complete && !self.was_removed(&key.device))
            .map(|(_, Downloaded { by, what, .. })| {
                let (by, what) = (tidy(by), tidy(what));
                format!(
                    "{by} did not get all of {what}. To send it, run bumblebee send again and download it there"
                )
            })
            .collect();
        stopped.sort();
        lines.append(&mut stopped);
        lines
    }

    fn unfinished_uploads(&self) -> bumblebee_core::Result<Vec<String>> {
        let devices = self.computer.devices()?;
        let began = |id: &str| lock(&self.last_received).contains_key(id);
        let transfers = self.store.transfers()?.into_iter();
        let unfinished = transfers.filter(|t| !t.complete && began(&t.id));
        Ok(unfinished
            .map(|t| {
                let sender = devices.iter().find(|d| Some(&d.id) == t.sender.as_ref());
                let sender = tidy(sender.map_or("a removed device", |device| &device.name));
                let percent = u128::from(t.received) * 100 / u128::from(t.size.max(1));
                format!(
                    "{} from {sender} is not complete, {percent}% is here. To go on, start bumblebee with the same folder again and open its page on {sender}",
                    tidy(&t.label)
                )
            })
            .collect())
    }

    /// Everything this computer offers right now.
    pub fn offered(&self) -> bumblebee_core::Result<Vec<String>> {
        let transfers = self.store.transfers()?.into_iter();
        let ours = transfers.filter(|transfer| transfer.sender.is_none());
        Ok(ours
            .map(|t| format!("{} ({})", t.label, count(t.files)))
            .collect())
    }

    fn remove_transfer(&self, id: &str) -> bumblebee_core::Result<()> {
        self.store.remove_transfer(id)?;
        self.forget_progress(id);
        Ok(())
    }

    fn forget_progress(&self, id: &str) {
        lock(&self.zips).remove(id);
        lock(&self.downloaded).remove(id);
        lock(&self.last_received).remove(id);
    }

    /// Announces a transfer when all of it is there.
    fn announce_arrival(&self, sender: &Device, id: &str) -> Result<()> {
        let transfer = self.store.transfer(id)?;
        if !transfer.complete || !lock(&self.arrived).insert(id.to_string()) {
            return Ok(());
        }
        let to = match &transfer.recipient {
            Recipient::Computer => None,
            Recipient::Everyone => Some("every device".to_string()),
            Recipient::Device(id) => {
                let devices = self.computer.devices()?;
                let device = devices.into_iter().find(|device| device.id == *id);
                Some(device.map_or("another device".to_string(), |device| device.name))
            }
        };
        let saved_as = transfer.saved_as.filter(|name| *name != transfer.label);
        let size = event::size(transfer.size);
        let amount = match transfer.files {
            1 => size,
            files => format!("{}, {size}", count(files)),
        };
        self.announce(Event::Sent {
            by: sender.name.clone(),
            what: format!("{} ({amount})", transfer.label),
            to,
            saved_as,
            problems: transfer.problems,
        });
        Ok(())
    }

    /// The downloads that are open but did not move for a while, in words. None of them is cut: a
    /// paused one looks the same, and goes on over the same connection. The system ends it when
    /// the other one doesn't answer for long.
    pub fn standing_still(&self) -> Vec<String> {
        let downloads = lock(&self.downloads);
        let still = downloads.values().filter(|download| {
            Arc::strong_count(&download.requests) > 1 && download.moved.elapsed() > *STANDS_STILL
        });
        let mut lines: Vec<String> = still
            .map(|download| {
                let (by, what) = (tidy(&download.by), tidy(&download.what));
                let state = match download.complete {
                    // Its first connection can hang while it goes on over another one.
                    true => format!(
                        "{by} has all of {what}, but one more download of it is open and stands still"
                    ),
                    false => format!(
                        "{by}'s download of {what} stands still. It may be paused, or {by} lost its connection"
                    ),
                };
                format!("{state}. bumblebee keeps waiting; Ctrl-C stops it")
            })
            .collect();
        lines.sort();
        lines
    }

    /// Notes which bytes of a download were sent, and announces it when it was all of them. The
    /// request keeps what this returns until it ends.
    fn note_download(
        &self,
        key: &DownloadKey,
        size: u64,
        sent: Sent,
        by: &str,
        what: &str,
    ) -> Arc<()> {
        let mut downloads = lock(&self.downloads);
        let download = downloads.entry(key.clone()).or_insert_with(|| Downloaded {
            by: by.to_string(),
            what: what.to_string(),
            requests: Arc::default(),
            moved: Instant::now(),
            parts: Coverage::default(),
            complete: false,
        });
        download.moved = Instant::now();
        let requests = download.requests.clone();
        download.parts.add(sent);
        if !download.parts.is_all_of(size) {
            return requests;
        }
        download.parts = Coverage::default();
        download.complete = true;
        drop(downloads);
        lock(&self.downloaded)
            .entry(key.transfer.clone())
            .or_default()
            .entry(key.device.clone())
            .or_default()
            .insert(key.part);
        self.announce(Event::Downloaded {
            transfer: key.transfer.clone(),
            by: by.to_string(),
            what: what.to_string(),
        });
        requests
    }

    /// The other devices whose browser received all of a transfer.
    fn downloaded_by(&self, transfer: &Transfer) -> Vec<String> {
        let downloaded = lock(&self.downloaded);
        let has_all = |parts: &HashSet<Part>| {
            parts.contains(&Part::All) || parts.len() as u64 == transfer.files
        };
        let devices = downloaded.get(&transfer.id).into_iter().flatten();
        let mut devices: Vec<_> = devices
            .filter(|(id, parts)| transfer.sender.as_ref() != Some(id) && has_all(parts))
            .map(|(id, _)| id.clone())
            .collect();
        devices.sort();
        devices
    }

    /// The answer to a request for `download`, which gets announced when the device has it.
    fn send<R: Read + Send + 'static>(
        self: &Arc<Self>,
        device: Device,
        (transfer, part): (String, Part),
        download: Download,
        what: String,
        request: &HeaderMap,
        open: impl FnOnce(u64) -> io::Result<R>,
    ) -> Result<Response> {
        let key = DownloadKey {
            transfer,
            device: device.id,
            part,
            etag: download.etag.clone(),
        };
        let (server, size) = (self.clone(), download.size);
        let running = self.running.clone();
        let open_request = OnceLock::new();
        let ends = self.ongoing.begin(&key.device);
        let mut response = download.respond(request, open, move |sent| {
            let _ = &running;
            let requests = server.note_download(&key, size, sent, &device.name, &what);
            let _ = open_request.set(requests);
        })?;
        response.extensions_mut().insert(ends);
        Ok(response)
    }

    /// Links for other devices, the most likely to work first. Falls back to this computer only.
    fn join_links(&self, join: &str) -> Vec<String> {
        let mut addresses: Vec<IpAddr> = network::local_addresses()
            .into_iter()
            .map(IpAddr::V4)
            .collect();
        if addresses.is_empty() {
            addresses.push([127, 0, 0, 1].into());
        }
        addresses
            .into_iter()
            .map(|address| format!("{}/#join={}", self.origin(address), join))
            .collect()
    }

    pub fn routes(self: Arc<Self>) -> Router {
        let host_check =
            middleware::from_fn_with_state(network::computer_name(), auth::refuse_unknown_hosts);
        let api = Router::new()
            .route("/api/info", get(server_info))
            .route("/api/pair", post(pair))
            .route("/api/me", put(rename))
            .route("/api/state", get(state))
            .route(
                "/api/transfers",
                post(begin).layer(DefaultBodyLimit::max(MAX_LIST_BODY)),
            )
            .route("/api/transfers/{id}", get(progress).delete(remove_transfer))
            .route(
                "/api/transfers/{id}/chunks",
                post(receive).layer(DefaultBodyLimit::max(MAX_CHUNKS_BODY)),
            )
            .route("/api/transfers/{id}/files", get(files))
            .route("/api/transfers/{id}/files/{index}", get(file))
            .route("/api/transfers/{id}/zip", get(zip))
            .route("/api/settings", get(settings).put(change_settings))
            .route("/api/devices/{id}", delete(remove_device))
            .route("/api/introduce", get(introduce_paired))
            .route("/api/reachable", post(reachable))
            .layer(DefaultBodyLimit::max(MAX_SMALL_BODY))
            .layer(middleware::from_fn_with_state(self.clone(), tell_trouble))
            .with_state(self);
        with_web_app(api.layer(host_check))
    }

    /// Runs blocking work, such as anything with the store, off the async threads.
    async fn run<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Arc<Self>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let server = self.clone();
        let work = move || {
            server.store.reopen_if_replaced()?;
            work(&server)
        };
        tokio::task::spawn_blocking(work)
            .await
            .unwrap_or_else(|panic| Err(std::io::Error::other(panic).into()))
    }

    async fn device(self: &Arc<Self>, headers: &HeaderMap) -> Result<Option<Device>> {
        let caller = self.caller(headers).await?;
        let device = caller.known.filter(|_| caller.connected);
        if let Some(device) = &device {
            lock(&self.last_seen).insert(device.id.clone(), Instant::now());
        }
        Ok(device)
    }

    async fn caller(self: &Arc<Self>, headers: &HeaderMap) -> Result<Caller> {
        let sessions = auth::sessions_of(headers, &self.session_cookies, self.options.tls);
        self.run(move |server| {
            let (pin, join) = server.access()?;
            let mut known = None;
            for session in sessions {
                let Some(device) = server.computer.device_by_session(&session)? else {
                    continue;
                };
                if counts(&device, pin.as_deref()) {
                    return Ok(Caller {
                        pin,
                        join,
                        known: Some(device),
                        connected: true,
                    });
                }
                known.get_or_insert(device);
            }
            Ok(Caller {
                pin,
                join,
                known,
                connected: false,
            })
        })
        .await
    }

    fn describe(&self, device: Device) -> DeviceInfo {
        let online = lock(&self.last_seen)
            .get(&device.id)
            .is_some_and(|at| at.elapsed() < ONLINE)
            || self.arriving.is_sending_anything(&device.id);
        DeviceInfo { device, online }
    }

    fn describe_transfer(&self, me: &Device, transfer: Transfer) -> TransferInfo {
        let sender = transfer.sender.as_deref();
        let sending = !transfer.complete
            && sender.is_some_and(|sender| self.arriving.is_sending(sender, &transfer.id));
        let downloaded_by = is_sender(me, &transfer).then(|| self.downloaded_by(&transfer));
        TransferInfo {
            transfer,
            sending,
            downloaded_by,
        }
    }

    /// Why nothing can be saved right now, for the owner, who may know the path and can fix it.
    fn save_problem(&self) -> Option<String> {
        let folder = self.store.save_dir().display();
        match self.store.save_problem()? {
            Error::SaveFolderMissing(_) => Some(format!(
                "Can’t reach the save folder {folder}. If it is on a drive, connect it again."
            )),
            Error::DiskFull => Some(format!(
                "The disk with the save folder {folder} is full. Free some space."
            )),
            _ => Some(format!(
                "Can’t save into {folder}. Allow bumblebee to write to it."
            )),
        }
    }

    /// The transfer, if this device may know about it.
    fn visible(&self, device: &Device, transfer: &str) -> Result<Transfer> {
        let transfer = self.store.transfer(transfer)?;
        if !may_see(device, &transfer) {
            return Err(ApiError::NOT_FOUND);
        }
        Ok(transfer)
    }

    /// Stores a part of a transfer.
    fn receive(&self, me: &Device, id: &str, body: &Body) -> Result<()> {
        let transfer = self.visible(me, id)?;
        if !is_sender(me, &transfer) {
            return Err(ApiError::Forbidden("Only the sender can add to this."));
        }
        let _running = self.running.clone();
        self.store.receive(id, &chunk::decode(&body.0)?)?;
        lock(&self.last_received).insert(id.to_string(), Instant::now());
        if !transfer.complete {
            // It has been stored, whatever goes wrong with telling about it.
            let _ = self.announce_arrival(me, id);
        }
        Ok(())
    }

    /// The transfer, if this device may read its files. What was sent to this computer is in the
    /// save folder, where its owner may have changed it, so it does not go back to the sender.
    fn readable(&self, device: &Device, transfer: &str) -> Result<Transfer> {
        let transfer = self.visible(device, transfer)?;
        if transfer.recipient == Recipient::Computer && !device.owner {
            return Err(ApiError::Forbidden("Those files are on the computer now."));
        }
        Ok(transfer)
    }

    fn settings(&self) -> Result<Value> {
        let (pin, join) = self.access()?;
        let urls = self.join_links(&join);
        let code = qr_code(&urls[0])?;
        let image = code.render::<svg::Color>().min_dimensions(240, 240).build();
        // Without the XML declaration it can go straight into a page.
        let qr = image.find("<svg").map_or("", |start| &image[start..]);
        Ok(json!({
            "pin": pin,
            "saveDir": self.store.save_dir(),
            "urls": urls,
            "qr": qr,
        }))
    }
}

/// Notices what another bumblebee on this computer changed: devices it removed, and the PIN.
async fn follow_others(server: Weak<Server>) {
    loop {
        let Some(server) = server.upgrade() else {
            return;
        };
        let _ = server.run(|s| Ok(s.forget_removed()?)).await;
        let _ = server.run(|s| Ok(s.access()?)).await;
        drop(server);
        tokio::time::sleep(LOOK_AT_OTHERS).await;
    }
}

/// Not a part of `follow_others`, because that can't go on while the save folder is gone.
async fn end_for_removed(server: Weak<Server>) {
    loop {
        tokio::time::sleep(LOOK_FOR_REMOVED).await;
        let Some(server) = server.upgrade() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || server.end_for_removed()).await;
    }
}

/// Notices also while nobody sends that the save folder is gone, say with its drive.
fn watch_save_folder(server: &Weak<Server>) {
    let mut said = false;
    loop {
        std::thread::sleep(LOOK_FOR_FOLDER);
        let Some(server) = server.upgrade() else {
            return;
        };
        said = match server.store.look_for_folder() {
            Some(problem) => said || server.tell(&problem.to_string()),
            None => false,
        };
    }
}

/// The reason why a file could not be saved may be gone after a moment.
async fn retry_problems(server: Weak<Server>) {
    let (mut wait, mut before) = (FIRST_RETRY, 0);
    loop {
        tokio::time::sleep(wait).await;
        let Some(server) = server.upgrade() else {
            return;
        };
        let left = server.run(|s| Ok(s.store.retry_problems()?)).await;
        let left = left.unwrap_or(before);
        wait = match left == 0 || left != before {
            true => FIRST_RETRY,
            false => LAST_RETRY.min(wait * 2),
        };
        before = left;
    }
}

/// Low error correction keeps it small, and screens do not get dirty.
pub fn qr_code(link: &str) -> std::io::Result<QrCode> {
    QrCode::with_error_correction_level(link, EcLevel::L)
        .map_err(|e| std::io::Error::other(e.to_string()))
}

/// Routes for `bumblebee introduce`: introductions only, nothing is stored.
pub fn introducer_routes(trust_proxy: bool) -> Router {
    let introductions = Introductions::new(false);
    let introduce = async move |ConnectInfo(from): ConnectInfo<SocketAddr>,
                                headers: HeaderMap,
                                upgrade: WebSocketUpgrade| {
        let address = match trust_proxy {
            true => forwarded_for(&headers),
            false => Some(from.ip()),
        };
        introductions.connect(upgrade, address, None)
    };
    let info = async || Json(info("introducer", "bumblebee", false, None));
    with_web_app(
        Router::new()
            .route("/api/info", get(info))
            .route("/api/introduce", get(introduce)),
    )
}

/// The last address in the list is the one our own proxy added; visitors can make up the rest.
fn forwarded_for(headers: &HeaderMap) -> Option<IpAddr> {
    let list = headers.get_all("x-forwarded-for").iter().next_back()?;
    let address = list.to_str().ok()?.rsplit(',').next()?.trim();
    // Some proxies add the port.
    let with_port = || Some(address.parse::<SocketAddr>().ok()?.ip());
    let bare = address.trim_start_matches('[').trim_end_matches(']');
    bare.parse().ok().or_else(with_port)
}

/// As an event, because a terminal may keep whoever writes to it waiting.
async fn tell_trouble(State(server): State<Arc<Server>>, request: Request, next: Next) -> Response {
    let response = next.run(request).await;
    if let Some(Trouble(trouble)) = response.extensions().get() {
        server.tell(trouble);
    }
    response
}

fn with_web_app(api: Router) -> Router {
    api.route("/api/{*path}", get(async || ApiError::NOT_FOUND))
        .fallback(get(web::app))
        .layer(middleware::from_fn(auth::refuse_other_sites))
        .layer(middleware::from_fn(web::add_security_headers))
}

fn info(mode: &str, name: &str, pin_required: bool, known_as: Option<String>) -> Value {
    json!({
        "mode": mode,
        "name": name,
        "version": env!("CARGO_PKG_VERSION"),
        "pinRequired": pin_required,
        "knownAs": known_as,
    })
}

#[derive(Serialize)]
struct DeviceInfo {
    #[serde(flatten)]
    device: Device,
    online: bool,
}

#[derive(Serialize)]
struct TransferInfo {
    #[serde(flatten)]
    transfer: Transfer,
    sending: bool,
    /// Only the sender is told.
    #[serde(rename = "downloadedBy", skip_serializing_if = "Option::is_none")]
    downloaded_by: Option<Vec<String>>,
}

fn is_sender(device: &Device, transfer: &Transfer) -> bool {
    transfer.sender.as_deref() == Some(&device.id)
}

fn may_see(device: &Device, transfer: &Transfer) -> bool {
    (is_sender(device, transfer) && !transfer.off_sender_list)
        || match &transfer.recipient {
            Recipient::Everyone => true,
            Recipient::Computer => device.owner && !transfer.off_owner_list,
            Recipient::Device(id) => *id == device.id,
        }
}

/// The device behind a request; refuses devices that are not paired.
struct Paired(Device);

impl FromRequestParts<Arc<Server>> for Paired {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, server: &Arc<Server>) -> Result<Self> {
        let device = server.device(&parts.headers).await?;
        let device = device.ok_or(ApiError::Unauthorized)?;
        parts.extensions.insert(server.ongoing.begin(&device.id));
        Ok(Paired(device))
    }
}

/// A device that sends a part of a transfer. `Body` notes every piece of it, because a part can
/// take minutes on slow Wi-Fi.
struct SendingPart {
    me: Device,
    id: String,
}

impl FromRequestParts<Arc<Server>> for SendingPart {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        server: &Arc<Server>,
    ) -> std::result::Result<Self, Response> {
        let paired = Paired::from_request_parts(parts, server).await;
        let Paired(me) = paired.map_err(IntoResponse::into_response)?;
        let path = Path::<String>::from_request_parts(parts, server).await;
        let Path(id) = path.map_err(IntoResponse::into_response)?;
        parts.extensions.insert(server.arriving.begin(&me.id, &id));
        Ok(Self { me, id })
    }
}

/// Refuses devices that were not paired with the owner link.
struct Owner;

impl FromRequestParts<Arc<Server>> for Owner {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, server: &Arc<Server>) -> Result<Self> {
        let Paired(device) = Paired::from_request_parts(parts, server).await?;
        match device.owner {
            true => Ok(Owner),
            false => Err(ApiError::Forbidden(
                "Only the owner of this computer can do that.",
            )),
        }
    }
}

/// A raw body, with errors in our own format.
struct Body(Bytes);

impl<S: Send + Sync> FromRequest<S> for Body {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self> {
        // On a time limit per piece, so a slow connection may take as long as it needs.
        let stopped = Arc::new(AtomicBool::new(false));
        let last_piece = request.extensions().get::<LastPiece>().cloned();
        let ends = request.extensions().get::<Ends>().cloned();
        let request = request.map(|body| {
            let stopped = stopped.clone();
            let pieces = body.into_data_stream().timeout(*MAX_PAUSE);
            axum::body::Body::from_stream(pieces.map(move |piece| {
                if let (Ok(_), Some(last_piece)) = (&piece, &last_piece) {
                    last_piece.note();
                }
                piece.unwrap_or_else(|too_long| {
                    stopped.store(true, Ordering::Relaxed);
                    Err(axum::Error::new(too_long))
                })
            }))
        });
        let read = tokio::select! {
            read = Bytes::from_request(request, state) => read,
            () = ended(ends) => return Err(ApiError::Unauthorized),
        };
        match read {
            Ok(body) => Ok(Body(body)),
            // A phone that was asleep goes on by itself after this.
            Err(_) if stopped.load(Ordering::Relaxed) => Err(ApiError::TooSlow),
            Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => Err(ApiError::Invalid(
                "That is too much for one request. Send less at once.".into(),
            )),
            Err(e) => Err(ApiError::Invalid(format!(
                "The request cannot be read: {}.",
                e.body_text()
            ))),
        }
    }
}

impl Body {
    fn json<T: DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_slice(&self.0)
            .map_err(|e| ApiError::Invalid(format!("The request is not right: {e}.")))
    }
}

async fn server_info(State(server): State<Arc<Server>>, headers: HeaderMap) -> Result<Json<Value>> {
    let caller = server.caller(&headers).await?;
    let waiting = caller.known.filter(|_| !caller.connected);
    let known_as = waiting.map(|device| device.name);
    let name = &server.options.name;
    Ok(Json(info("server", name, caller.pin.is_some(), known_as)))
}

#[derive(Deserialize)]
struct PairRequest {
    name: String,
    pin: Option<String>,
    join: Option<String>,
    owner: Option<String>,
}

async fn pair(
    State(server): State<Arc<Server>>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response> {
    let request = body.json()?;
    let caller = server.caller(&headers).await?;
    let_in(&server, caller, request, from.ip()).await
}

async fn let_in(
    server: &Arc<Server>,
    caller: Caller,
    request: PairRequest,
    from: IpAddr,
) -> Result<Response> {
    let given = |given: &Option<String>, secret: &str| {
        given
            .as_deref()
            .is_some_and(|given| secret::matches(given, secret))
    };
    let owner = given(&request.owner, &server.owner_token);

    if caller.connected
        && let Some(mut device) = caller.known
    {
        if owner && !device.owner {
            device.owner = true;
            let id = device.id.clone();
            server.run(move |s| Ok(s.computer.make_owner(&id)?)).await?;
        }
        lock(&server.last_seen).insert(device.id.clone(), Instant::now());
        return Ok(Json(json!({"device": server.describe(device)})).into_response());
    }

    let (pin, join) = (caller.pin, caller.join);
    // Links hold far too much randomness to guess, so only guesses at the PIN are counted, and
    // someone else's guessing never locks out a scanned QR code.
    let without_pin = pin.is_none() && !owner;
    if let Some(pin) = pin
        && !owner
        && !given(&request.join, &join)
    {
        if request.pin.is_none() {
            return Err(ApiError::WrongPin);
        }
        let right = || given(&request.pin, &pin).then_some(());
        match server.wrong_pins.limit(from, right) {
            Ok(Some(())) => {}
            Ok(None) => return Err(ApiError::WrongPin),
            Err(retry_after) => return Err(ApiError::TooManyAttempts { retry_after }),
        }
    }

    // It connected when there was no PIN, and goes on as the device it was.
    if let Some(mut device) = caller.known {
        device.owner |= owner;
        let id = device.id.clone();
        device.name = server
            .run(move |s| {
                match owner {
                    true => s.computer.make_owner(&id)?,
                    false => s.computer.pin_entered(&id)?,
                }
                Ok(s.computer.rename_device(&id, &request.name)?)
            })
            .await?;
        lock(&server.last_seen).insert(device.id.clone(), Instant::now());
        server.announce(Event::Connected {
            device: device.name.clone(),
        });
        return Ok(Json(json!({"device": server.describe(device)})).into_response());
    }

    let (device, session) = server
        .run(move |s| {
            let added = s.computer.add_device(&request.name, owner, without_pin)?;
            Ok(added)
        })
        .await?;
    lock(&server.last_seen).insert(device.id.clone(), Instant::now());
    server.announce(Event::Connected {
        device: device.name.clone(),
    });
    let name = server.session_cookies.last().expect("there is one");
    let cookie = auth::session_cookie(name, &session, server.options.tls);
    let body = Json(json!({"device": server.describe(device)}));
    Ok(([(header::SET_COOKIE, cookie)], body).into_response())
}

#[derive(Deserialize)]
struct RenameRequest {
    name: String,
}

async fn rename(
    State(server): State<Arc<Server>>,
    Paired(mut device): Paired,
    body: Body,
) -> Result<Json<DeviceInfo>> {
    let request: RenameRequest = body.json()?;
    let id = device.id.clone();
    device.name = server
        .run(move |s| Ok(s.computer.rename_device(&id, &request.name)?))
        .await?;
    Ok(Json(server.describe(device)))
}

async fn state(State(server): State<Arc<Server>>, Paired(me): Paired) -> Result<Json<Value>> {
    server
        .run(move |s| {
            let devices: Vec<_> = s
                .computer
                .devices()?
                .into_iter()
                .map(|d| s.describe(d))
                .collect();
            let mut transfers = s.store.transfers()?;
            transfers.retain(|transfer| may_see(&me, transfer));
            let transfers = transfers.into_iter().map(|t| s.describe_transfer(&me, t));
            let transfers: Vec<_> = transfers.collect();
            let save_problem = match me.owner {
                true => s.save_problem(),
                false => None,
            };
            let nearby = s.options.discovery.as_ref().map(Discovery::nearby);
            Ok(Json(json!({
                "me": s.describe(me),
                "computer": s.options.name,
                "saveFolder": s.store.save_folder_name(),
                "devices": devices,
                "transfers": transfers,
                "nearby": nearby.unwrap_or_default(),
                "saveProblem": save_problem,
            })))
        })
        .await
}

#[derive(Deserialize)]
struct BeginRequest {
    recipient: Recipient,
    files: Vec<FileMeta>,
}

async fn begin(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    body: Body,
) -> Result<Json<Value>> {
    server
        .run(move |s| {
            let request: BeginRequest = body.json()?;
            if let Recipient::Device(id) = &request.recipient
                && !s.computer.devices()?.iter().any(|device| device.id == *id)
            {
                return Err(ApiError::NOT_FOUND);
            }
            let _running = s.running.clone();
            let transfer = s.store.begin(&me.id, &request.recipient, &request.files)?;
            let missing = s.store.missing(&transfer.id)?;
            // The first part follows in a moment.
            s.arriving.begin(&me.id, &transfer.id);
            lock(&s.last_received).insert(transfer.id.clone(), Instant::now());
            if transfer.complete {
                let _ = s.announce_arrival(&me, &transfer.id);
            }
            Ok(Json(json!({
                "transfer": s.describe_transfer(&me, transfer),
                "chunkSize": CHUNK_SIZE,
                "missing": missing,
            })))
        })
        .await
}

async fn progress(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    server
        .run(move |s| {
            let transfer = s.visible(&me, &id)?;
            let missing = s.store.missing(&id)?;
            let transfer = s.describe_transfer(&me, transfer);
            Ok(Json(json!({"transfer": transfer, "missing": missing})))
        })
        .await
}

async fn receive(
    State(server): State<Arc<Server>>,
    part: SendingPart,
    body: Body,
) -> Result<StatusCode> {
    server
        .run(move |s| {
            let SendingPart { me, id } = part;
            s.receive(&me, &id, &body).or_else(|error| {
                // It was let in when it began, and may have been removed since, with its transfers.
                match s
                    .computer
                    .devices()?
                    .iter()
                    .any(|device| device.id == me.id)
                {
                    true => Err(error),
                    false => Err(ApiError::Unauthorized),
                }
            })?;
            Ok(StatusCode::NO_CONTENT)
        })
        .await
}

async fn remove_transfer(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    server
        .run(move |s| {
            let transfer = s.store.transfer(&id)?;
            let allowed = me.owner
                || is_sender(&me, &transfer)
                || transfer.recipient == Recipient::Device(me.id.clone());
            if !allowed {
                return Err(match may_see(&me, &transfer) {
                    true => ApiError::Forbidden("Only the sender can remove this."),
                    false => ApiError::NOT_FOUND,
                });
            }
            let saved = transfer.recipient == Recipient::Computer
                && transfer.complete
                && transfer.problems == 0;
            if saved {
                // Nothing is left to stop or to delete, so each side only tidies its own list.
                let sender = is_sender(&me, &transfer);
                s.store.take_off_list(&id, sender, me.owner)?;
                s.forget_progress(&id);
                return Ok(StatusCode::NO_CONTENT);
            }
            s.remove_transfer(&id)?;
            if transfer.sender.is_none() {
                s.announce(Event::Removed {
                    transfer: id,
                    what: transfer.label,
                });
            }
            Ok(StatusCode::NO_CONTENT)
        })
        .await
}

async fn files(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path(id): Path<String>,
) -> Result<Response> {
    server
        .run(move |s| {
            s.visible(&me, &id)?;
            Ok(Json(s.store.files(&id)?).into_response())
        })
        .await
}

/// A finished file that was moved or deleted since is simply not there any more.
fn missing_file(error: std::io::Error) -> ApiError {
    match error.kind() {
        std::io::ErrorKind::NotFound => ApiError::NOT_FOUND,
        _ => error.into(),
    }
}

async fn file(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path((id, index)): Path<(String, u32)>,
    headers: HeaderMap,
) -> Result<Response> {
    server
        .run(move |s| {
            s.readable(&me, &id)?;
            let found = s.store.downloads(&id, Some(index))?.pop();
            let found = found.ok_or(ApiError::NOT_FOUND)?;
            let mut file = File::open(&found.location).map_err(missing_file)?;
            let metadata = file.metadata()?;
            let changed = metadata.modified()?.duration_since(UNIX_EPOCH);
            let changed = changed.map_or(0, |d| d.as_nanos());
            let name = FilePath::new(&found.path).file_name().unwrap_or_default();
            let name = name.to_string_lossy().into_owned();
            let download = Download {
                name: name.clone(),
                content_type: mime_guess::from_path(&found.path)
                    .first_or_octet_stream()
                    .to_string(),
                size: metadata.len(),
                etag: format!("{id}-{index}-{:x}-{changed:x}", metadata.len()),
            };
            s.send(
                me,
                (id, Part::File(index)),
                download,
                name,
                &headers,
                move |start| {
                    file.seek(SeekFrom::Start(start))?;
                    Ok(file)
                },
            )
        })
        .await
}

async fn zip(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response> {
    server
        .run(move |s| {
            let transfer = s.readable(&me, &id)?;
            if !transfer.complete {
                return Err(ApiError::Invalid("These files are still arriving.".into()));
            }
            let mut zip = Arc::new(Zip::new(s.store.downloads(&id, None)?).map_err(missing_file)?);
            // Keep the one we had, with its checksums, as long as no file changed.
            match lock(&s.zips).entry(id.clone()) {
                Entry::Occupied(mut known) => {
                    if known.get().etag() == zip.etag() {
                        zip = known.get().clone();
                    } else {
                        known.insert(zip.clone());
                    }
                }
                Entry::Vacant(free) => {
                    free.insert(zip.clone());
                }
            }
            let download = Download {
                name: format!("{}.zip", transfer.label),
                content_type: "application/zip".to_string(),
                size: zip.size(),
                etag: zip.etag().to_string(),
            };
            let open = |start| Ok(ZipReader::new(zip, start));
            s.send(
                me,
                (id, Part::All),
                download,
                transfer.label,
                &headers,
                open,
            )
        })
        .await
}

#[derive(Deserialize)]
struct ReachableRequest {
    address: String,
}

/// Whether another computer runs bumblebee. The page can't find that out itself.
async fn reachable(
    State(server): State<Arc<Server>>,
    _: Paired,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    body: Body,
) -> Result<Json<Value>> {
    let request: ReachableRequest = body.json()?;
    let address = reachable::parse(&request.address).ok_or_else(|| {
        ApiError::Invalid("Only addresses like http://192.168.1.5:7878 can be checked.".into())
    })?;
    // Every question counts, whatever the answer.
    server
        .reachable_questions
        .limit(from.ip(), || None::<()>)
        .map_err(|retry_after| ApiError::TooManyAttempts { retry_after })?;
    Ok(Json(json!({"answers": reachable::answers(address).await})))
}

async fn settings(State(server): State<Arc<Server>>, _: Owner) -> Result<Json<Value>> {
    server.run(|s| s.settings().map(Json)).await
}

async fn change_settings(
    State(server): State<Arc<Server>>,
    _: Owner,
    body: Body,
) -> Result<Json<Value>> {
    let pin = match body.json::<Value>()?.get("pin") {
        Some(Value::Null) => None,
        Some(Value::String(pin)) => {
            auth::check_pin(pin)?;
            Some(pin.clone())
        }
        _ => return Err(ApiError::Invalid("The new PIN is missing.".into())),
    };
    server
        .run(move |s| {
            {
                // Held, so that nobody takes this for a change by another bumblebee.
                let mut access = lock(&s.access);
                s.computer
                    .set_setting(PIN_SETTING, pin.as_deref().unwrap_or(PIN_OFF))?;
                *access = Access::new(PinChoice::Kept, pin);
            }
            s.leave_out_those_without_pin()?;
            s.announce(Event::InvitationChanged);
            s.settings().map(Json)
        })
        .await
}

async fn remove_device(
    State(server): State<Arc<Server>>,
    _: Owner,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    server
        .run(move |s| {
            s.computer.remove_device(&id)?;
            // Before the store, which may have trouble.
            s.let_go(&id);
            s.store.forget_device(&id)?;
            Ok(StatusCode::NO_CONTENT)
        })
        .await
}

async fn introduce_paired(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    server
        .introductions
        .clone()
        .connect(upgrade, Some(from.ip()), Some(me.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn an_upload_that_stops_is_given_up_but_a_slow_one_is_not() {
        let pieces = |count: u32, pause| {
            let pieces = tokio_stream::iter(0..count).then(move |_| async move {
                tokio::time::sleep(pause).await;
                Ok::<_, std::io::Error>("ab")
            });
            Request::new(axum::body::Body::from_stream(pieces))
        };
        let slow = Body::from_request(pieces(100, Duration::from_secs(30)), &()).await;
        assert_eq!(slow.unwrap().0.len(), 200);
        let stopped = Body::from_request(pieces(1, Duration::from_secs(3600)), &());
        let result = tokio::time::timeout(Duration::from_secs(120), stopped).await;
        let answer = result.unwrap().err().unwrap().into_response();
        // The page tries again after a 503, but not after a 400.
        assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    /// A device and an upload of one small file from it.
    fn upload(server: &Server) -> (Device, String) {
        let (tablet, _) = server.computer.add_device("tablet", false, false).unwrap();
        let film = FileMeta {
            path: "film.mp4".into(),
            size: 4,
            modified: 0,
        };
        let begun = server
            .store
            .begin(&tablet.id, &Recipient::Computer, &[film]);
        let id = begun.unwrap().id;
        lock(&server.last_received).insert(id.clone(), Instant::now());
        (tablet, id)
    }

    fn server(folder: &std::path::Path) -> Arc<Server> {
        let options = Options {
            name: "desk".into(),
            port: 0,
            pin: PinChoice::Kept,
            tls: false,
            discovery: None,
        };
        let computer = Computer::open(&folder.join("settings")).unwrap();
        Server::new(Store::open(folder).unwrap(), computer, options).unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_upload_is_running_until_its_arrival_is_announced() {
        let folder = tempfile::tempdir().unwrap();
        let server = server(folder.path());
        let mut events = server.events();
        let (tablet, id) = upload(&server);
        let mut frames = Vec::new();
        chunk::encode(0, 0, b"film", &mut frames);
        // Announcing waits for this, so everything is stored and nothing said yet.
        let hold = lock(&server.arrived);
        let answer = tokio::spawn(receive(
            State(server.clone()),
            SendingPart {
                me: tablet,
                id: id.clone(),
            },
            Body(frames.into()),
        ));
        while !server.store.transfer(&id).unwrap().complete {
            std::thread::sleep(Duration::from_millis(5));
        }
        let (busy, announced) = (server.is_busy(), events.try_recv().is_ok());
        drop(hold);
        answer.await.unwrap().ok().unwrap();
        assert!(busy && !announced, "busy: {busy}, announced: {announced}");
        assert!(matches!(events.try_recv(), Ok(Event::Sent { .. })));
        assert!(!server.is_busy());
    }

    #[tokio::test]
    async fn news_that_comes_while_looking_for_transfers_is_not_missed() {
        let folder = tempfile::tempdir().unwrap();
        let server = server(folder.path());
        let events = server.events();
        let (_, id) = upload(&server);
        // Looking for running transfers waits for this.
        let mut hold = lock(&server.last_received);
        let watched = server.clone();
        let looking = std::thread::spawn(move || watched.is_finished(&events));
        std::thread::sleep(Duration::from_millis(200));
        server.announce(Event::Connected {
            device: "tablet".into(),
        });
        hold.remove(&id);
        drop(hold);
        assert!(!looking.join().unwrap());
    }

    #[tokio::test]
    async fn turning_the_pin_off_and_on_does_not_count_as_entering_it() {
        let folder = tempfile::tempdir().unwrap();
        let server = server(folder.path());
        let (device, session) = server.computer.add_device("phone", false, true).unwrap();
        let cookie = format!("{}={session}", server.session_cookies[0]);
        let headers = HeaderMap::from_iter([(header::COOKIE, cookie.parse().unwrap())]);

        let caller = server.caller(&headers).await.unwrap();
        server.computer.set_setting(PIN_SETTING, PIN_OFF).unwrap();
        let request = PairRequest {
            name: "phone".into(),
            pin: None,
            join: None,
            owner: None,
        };
        let answer = let_in(&server, caller, request, [127, 0, 0, 1].into()).await;
        assert!(matches!(answer, Err(ApiError::WrongPin)));
        let devices = server.computer.devices().unwrap();
        assert!(devices[0].id == device.id && devices[0].without_pin);
    }
}
