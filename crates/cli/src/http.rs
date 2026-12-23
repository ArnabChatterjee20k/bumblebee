//! The HTTP side of docs/protocol.md.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::fmt;
use std::fs::File;
use std::io::{Seek, SeekFrom};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path as FilePath, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Path, Request, State,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode, header};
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
use tokio_stream::StreamExt;

use crate::auth::{self, Access, Attempts};
use crate::discovery::Discovery;
use crate::download::Download;
use crate::error::ApiError;
use crate::introductions::Introductions;
use crate::zip::{Zip, ZipReader};
use crate::{network, web};

const ONLINE: Duration = Duration::from_secs(10);
/// How often to look for devices that another bumblebee on this computer removed.
const LOOK_FOR_REMOVED: Duration = Duration::from_secs(10);
const MAX_CHUNKS_BODY: usize = 9 * 1024 * 1024;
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
#[derive(Serialize, Deserialize)]
pub struct Invitation {
    /// Whoever opens this may change settings.
    pub owner_link: String,
    pub join_link: String,
    pub pin: Option<String>,
}

/// Files this computer offers to every device.
#[derive(Serialize, Deserialize)]
pub struct Offer {
    pub id: String,
    pub label: String,
    pub files: u64,
    /// Paths that cannot be offered, and why.
    pub skipped: Vec<String>,
}

impl fmt::Display for Offer {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let files = if self.files == 1 { "file" } else { "files" };
        write!(f, "{} ({} {files})", self.label, self.files)
    }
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
    last_seen: Mutex<HashMap<String, Instant>>,
    /// Zips being downloaded, with the checksums worked out so far.
    zips: Mutex<HashMap<String, Arc<Zip>>>,
    introductions: Arc<Introductions>,
}

type Result<T, E = ApiError> = std::result::Result<T, E>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Server {
    pub fn new(
        store: Store,
        computer: Computer,
        mut options: Options,
    ) -> anyhow::Result<Arc<Self>> {
        let pin = std::mem::replace(&mut options.pin, PinChoice::Kept);
        computer.setting_or(PIN_SETTING, &secret::pin())?;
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
            access: Mutex::new(Access::new(pin)),
            owner_token: auth::link_token(),
            wrong_pins: Attempts::new(5, 30),
            last_seen: Mutex::default(),
            zips: Mutex::default(),
            introductions: Introductions::new(true),
        });
        // Trouble with the disk may be over the next time, and must not keep it from starting.
        let _ = server.forget_removed();
        tokio::spawn(keep_forgetting(Arc::downgrade(&server)));
        tokio::spawn(retry_problems(Arc::downgrade(&server)));
        Ok(server)
    }

    /// The PIN for new devices. Read each time, because another bumblebee on this computer may
    /// have changed it.
    fn pin(&self) -> bumblebee_core::Result<Option<String>> {
        let choice = lock(&self.access).pin.clone();
        Ok(match choice {
            PinChoice::Off => None,
            PinChoice::Given(pin) => Some(pin),
            PinChoice::Kept => {
                let kept = self.computer.setting(PIN_SETTING)?;
                kept.filter(|pin| pin != PIN_OFF)
            }
        })
    }

    /// Lets go of what belongs to devices that were removed, here or by another bumblebee.
    fn forget_removed(&self) -> bumblebee_core::Result<()> {
        let mut known = self.store.device_ids()?;
        known.extend(self.introductions.devices());
        for id in self.computer.removed(known)? {
            self.introductions.remove_device(&id);
            self.store.forget_device(&id)?;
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
        Ok(Invitation {
            owner_link: format!("{origin}/#owner={}", self.owner_token),
            join_link: self.join_links().swap_remove(0),
            pin: self.pin()?,
        })
    }

    pub fn offer(&self, paths: &[PathBuf]) -> bumblebee_core::Result<Offer> {
        offer(&self.store, paths)
    }

    /// Stops offering files. Running downloads go on.
    pub fn withdraw(&self, offer: &str) {
        // Its owner may have removed it already.
        let _ = self.remove_transfer(offer);
    }

    fn remove_transfer(&self, id: &str) -> bumblebee_core::Result<()> {
        self.store.remove_transfer(id)?;
        lock(&self.zips).remove(id);
        Ok(())
    }

    /// Links for other devices, the most likely to work first. Falls back to this computer only.
    fn join_links(&self) -> Vec<String> {
        let mut addresses: Vec<IpAddr> = network::local_addresses()
            .into_iter()
            .map(IpAddr::V4)
            .collect();
        if addresses.is_empty() {
            addresses.push([127, 0, 0, 1].into());
        }
        let access = lock(&self.access);
        addresses
            .into_iter()
            .map(|address| format!("{}/#join={}", self.origin(address), access.join))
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
            .with_state(self);
        with_web_app(api.layer(host_check))
    }

    /// Runs blocking work, such as anything with the store, off the async threads.
    async fn run<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let server = self.clone();
        tokio::task::spawn_blocking(move || work(&server))
            .await
            .unwrap_or_else(|panic| Err(std::io::Error::other(panic).into()))
    }

    async fn device(self: &Arc<Self>, headers: &HeaderMap) -> Result<Option<Device>> {
        let sessions = auth::sessions_of(headers, &self.session_cookies, self.options.tls);
        let device = self
            .run(move |server| {
                for session in sessions {
                    if let Some(device) = server.computer.device_by_session(&session)? {
                        return Ok(Some(device));
                    }
                }
                Ok(None)
            })
            .await?;
        if let Some(device) = &device {
            lock(&self.last_seen).insert(device.id.clone(), Instant::now());
        }
        Ok(device)
    }

    fn describe(&self, device: Device) -> DeviceInfo {
        let online = lock(&self.last_seen)
            .get(&device.id)
            .is_some_and(|at| at.elapsed() < ONLINE);
        DeviceInfo { device, online }
    }

    /// Why nothing can be saved right now, for the owner, who may know the path and can fix it.
    fn save_problem(&self) -> Option<String> {
        let folder = self.store.save_dir().display();
        match self.store.save_problem()? {
            Error::SaveFolderMissing(_) => Some(format!(
                "Can’t reach the save folder {folder}. If it is on a drive, connect it again."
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
        let urls = self.join_links();
        let code = qr_code(&urls[0])?;
        let image = code.render::<svg::Color>().min_dimensions(240, 240).build();
        // Without the XML declaration it can go straight into a page.
        let qr = image.find("<svg").map_or("", |start| &image[start..]);
        Ok(json!({
            "pin": self.pin()?,
            "saveDir": self.store.save_dir(),
            "urls": urls,
            "qr": qr,
        }))
    }
}

async fn keep_forgetting(server: Weak<Server>) {
    loop {
        tokio::time::sleep(LOOK_FOR_REMOVED).await;
        let Some(server) = server.upgrade() else {
            return;
        };
        let _ = server.run(|s| Ok(s.forget_removed()?)).await;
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
    let info = async || Json(info("introducer", "bumblebee", false));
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

fn with_web_app(api: Router) -> Router {
    api.route("/api/{*path}", get(async || ApiError::NOT_FOUND))
        .fallback(get(web::app))
        .layer(middleware::from_fn(auth::refuse_other_sites))
        .layer(middleware::from_fn(web::add_security_headers))
}

fn info(mode: &str, name: &str, pin_required: bool) -> Value {
    json!({
        "mode": mode,
        "name": name,
        "version": env!("CARGO_PKG_VERSION"),
        "pinRequired": pin_required,
    })
}

#[derive(Serialize)]
struct DeviceInfo {
    #[serde(flatten)]
    device: Device,
    online: bool,
}

fn may_see(device: &Device, transfer: &Transfer) -> bool {
    transfer.sender.as_deref() == Some(&device.id)
        || match &transfer.recipient {
            Recipient::Everyone => true,
            Recipient::Computer => device.owner,
            Recipient::Device(id) => *id == device.id,
        }
}

/// The device behind a request; refuses devices that are not paired.
struct Paired(Device);

impl FromRequestParts<Arc<Server>> for Paired {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, server: &Arc<Server>) -> Result<Self> {
        let device = server.device(&parts.headers).await?;
        device.map(Paired).ok_or(ApiError::Unauthorized)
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
        let request = request.map(|body| {
            let stopped = stopped.clone();
            let pieces = body.into_data_stream().timeout(*MAX_PAUSE);
            axum::body::Body::from_stream(pieces.map(move |piece| {
                piece.unwrap_or_else(|too_long| {
                    stopped.store(true, Ordering::Relaxed);
                    Err(axum::Error::new(too_long))
                })
            }))
        });
        match Bytes::from_request(request, state).await {
            Ok(body) => Ok(Body(body)),
            // A phone that was asleep goes on by itself after this.
            Err(_) if stopped.load(Ordering::Relaxed) => Err(ApiError::TooSlow),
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

async fn server_info(State(server): State<Arc<Server>>) -> Result<Json<Value>> {
    let pin = server.run(|s| Ok(s.pin()?)).await?;
    Ok(Json(info("server", &server.options.name, pin.is_some())))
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
    let request: PairRequest = body.json()?;
    let given = |given: &Option<String>, secret: &str| {
        given
            .as_deref()
            .is_some_and(|given| secret::matches(given, secret))
    };
    let owner = given(&request.owner, &server.owner_token);

    if let Some(mut device) = server.device(&headers).await? {
        if owner && !device.owner {
            device.owner = true;
            let id = device.id.clone();
            server.run(move |s| Ok(s.computer.make_owner(&id)?)).await?;
        }
        return Ok(Json(json!({"device": server.describe(device)})).into_response());
    }

    let pin = server.run(|s| Ok(s.pin()?)).await?;
    let join = lock(&server.access).join.clone();
    // Links hold far too much randomness to guess, so only guesses at the PIN are counted, and
    // someone else's guessing never locks out a scanned QR code.
    if let Some(pin) = pin
        && !owner
        && !given(&request.join, &join)
    {
        if request.pin.is_none() {
            return Err(ApiError::WrongPin);
        }
        let right = || given(&request.pin, &pin).then_some(());
        match server.wrong_pins.limit(from.ip(), right) {
            Ok(Some(())) => {}
            Ok(None) => return Err(ApiError::WrongPin),
            Err(retry_after) => return Err(ApiError::TooManyAttempts { retry_after }),
        }
    }

    let (device, session) = server
        .run(move |s| Ok(s.computer.add_device(&request.name, owner)?))
        .await?;
    lock(&server.last_seen).insert(device.id.clone(), Instant::now());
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
            let save_problem = match me.owner {
                true => s.save_problem(),
                false => None,
            };
            let nearby = s.options.discovery.as_ref().map(Discovery::nearby);
            Ok(Json(json!({
                "me": s.describe(me),
                "computer": s.options.name,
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
            let transfer = s.store.begin(&me.id, &request.recipient, &request.files)?;
            let missing = s.store.missing(&transfer.id)?;
            Ok(Json(json!({
                "transfer": transfer,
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
            Ok(Json(json!({"transfer": transfer, "missing": missing})))
        })
        .await
}

async fn receive(
    State(server): State<Arc<Server>>,
    Paired(me): Paired,
    Path(id): Path<String>,
    body: Body,
) -> Result<StatusCode> {
    server
        .run(move |s| {
            let transfer = s.visible(&me, &id)?;
            if transfer.sender.as_deref() != Some(&me.id) {
                return Err(ApiError::Forbidden("Only the sender can add to this."));
            }
            s.store.receive(&id, &chunk::decode(&body.0)?)?;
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
                || transfer.sender.as_deref() == Some(&me.id)
                || transfer.recipient == Recipient::Device(me.id.clone());
            if !allowed {
                return Err(match may_see(&me, &transfer) {
                    true => ApiError::Forbidden("Only the sender can remove this."),
                    false => ApiError::NOT_FOUND,
                });
            }
            s.remove_transfer(&id)?;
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
            let download = Download {
                name: name.to_string_lossy().into_owned(),
                content_type: mime_guess::from_path(&found.path)
                    .first_or_octet_stream()
                    .to_string(),
                size: metadata.len(),
                etag: format!("{id}-{index}-{:x}-{changed:x}", metadata.len()),
            };
            Ok(download.respond(&headers, move |start| {
                file.seek(SeekFrom::Start(start))?;
                Ok(file)
            })?)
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
            match lock(&s.zips).entry(id) {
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
            Ok(download.respond(&headers, |start| Ok(ZipReader::new(zip, start)))?)
        })
        .await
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
            s.computer
                .set_setting(PIN_SETTING, pin.as_deref().unwrap_or(PIN_OFF))?;
            *lock(&s.access) = Access::new(PinChoice::Kept);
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
            lock(&s.last_seen).remove(&id);
            // Its open connection ends even if the store has trouble.
            s.introductions.remove_device(&id);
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
}
