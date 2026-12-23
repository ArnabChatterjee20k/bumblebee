//! Helps devices find each other and set up a direct connection. No files pass through here.
//!
//! Devices that share a secret room, or that are near each other, can exchange signals. Nobody
//! learns of a room they are not in.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use bumblebee_core::{clean_device_name, secret};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tokio::time::{MissedTickBehavior, timeout};

use crate::auth::{Attempts, network_of};
use crate::error::ApiError;

const MAX_MESSAGE: usize = 64 * 1024;
const MAX_ROOMS: usize = 32;
/// Of connections in one room, or near each other.
const MAX_GROUP: usize = 64;
const MAX_PEERS: usize = 10_000;
const MAX_PER_ADDRESS: usize = 64;
/// Tabs of one paired device, so that it leaves room for others. Connections that were cut off
/// count for a moment too.
const MAX_PER_DEVICE: usize = 16;
/// A device may send this many messages at once, then one per `MESSAGE_PAUSE`.
const MESSAGE_BURST: u32 = 200;
const MESSAGE_PAUSE: Duration = Duration::from_millis(50);
/// Bytes of messages waiting for a slow device before it is dropped. Holds several of the longest.
const MAX_WAITING: usize = 512 * 1024;
const PING_EVERY: Duration = Duration::from_secs(10);
const SILENCE_LIMIT: Duration = Duration::from_secs(30);
const CODE_LIFE: Duration = Duration::from_secs(5 * 60);

pub struct Introductions {
    /// Everyone on a home server is near; on a public one, those behind the same address are.
    home: bool,
    state: Mutex<State>,
    wrong_codes: Attempts,
    new_codes: Attempts,
}

#[derive(Default)]
struct State {
    peers: HashMap<String, Peer>,
    groups: HashMap<Group, HashSet<String>>,
    codes: HashMap<String, Code>,
    /// Counts up each time a page shows itself.
    turns: u64,
}

struct Peer {
    name: String,
    groups: Vec<Group>,
    /// `None` when a proxy did not say.
    address: Option<IpAddr>,
    /// The paired device behind it, on a home server.
    device: Option<String>,
    /// When it last showed itself. Of several tabs of one device, the highest is the one in use.
    turn: u64,
    outbox: mpsc::UnboundedSender<Waiting>,
    /// Bytes `outbox` still has room for.
    room_left: Arc<Semaphore>,
    /// Tells the connection that others came, went or changed. It makes the list when it can send
    /// it, so lists never pile up.
    others_changed: watch::Sender<()>,
}

/// A message on its way. Its bytes count as waiting until it is dropped.
struct Waiting {
    text: Utf8Bytes,
    _bytes: OwnedSemaphorePermit,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Group {
    Room(String),
    Near(Option<IpAddr>),
}

struct Code {
    room: String,
    creator: String,
    expires: Instant,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Request {
    Hello { name: String, rooms: Vec<String> },
    CreateCode,
    UseCode { code: String },
    Signal { to: String, data: Value },
}

#[derive(Serialize)]
struct PeerInfo<'a> {
    id: &'a str,
    name: &'a str,
    device: Option<&'a str>,
    rooms: Vec<&'a str>,
    nearby: bool,
    address: Option<IpAddr>,
}

impl Introductions {
    pub fn new(home: bool) -> Arc<Self> {
        Arc::new(Self {
            home,
            state: Mutex::default(),
            wrong_codes: Attempts::new(5, 1000),
            new_codes: Attempts::new(20, 1000),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Turns a request into a connection that takes part.
    pub fn connect(
        self: Arc<Self>,
        upgrade: WebSocketUpgrade,
        address: Option<IpAddr>,
        device: Option<String>,
    ) -> Result<Response, ApiError> {
        let address = address.map(|address| address.to_canonical());
        let id = secret::id();
        let (outbox, messages) = mpsc::unbounded_channel();
        let (others_changed, changes) = watch::channel(());
        {
            let mut state = self.state();
            let network = address.map(network_of);
            let same = |peer: &&Peer| peer.address.map(network_of) == network;
            let own = |peer: &&Peer| device.is_some() && peer.device == device;
            if state.peers.len() >= MAX_PEERS
                || state.peers.values().filter(own).count() >= MAX_PER_DEVICE
                || network.is_some() && state.peers.values().filter(same).count() >= MAX_PER_ADDRESS
            {
                return Err(ApiError::TooManyAttempts { retry_after: 60 });
            }
            let peer = Peer {
                name: String::new(),
                groups: Vec::new(),
                address,
                device,
                turn: 0,
                outbox,
                room_left: Arc::new(Semaphore::new(MAX_WAITING)),
                others_changed,
            };
            state.peers.insert(id.clone(), peer);
        }
        let member = Member {
            id,
            introductions: self,
        };
        Ok(upgrade
            .max_message_size(MAX_MESSAGE)
            .max_frame_size(MAX_MESSAGE)
            .on_upgrade(move |socket| member.talk(socket, messages, changes)))
    }

    /// The paired devices that are connected right now.
    pub fn devices(&self) -> Vec<String> {
        let state = self.state();
        let devices = state.peers.values().filter_map(|peer| peer.device.clone());
        devices.collect()
    }

    /// Cuts off a device that is no longer paired.
    pub fn remove_device(&self, device: &str) {
        let mut state = self.state();
        let gone: Vec<String> = state
            .peers
            .iter()
            .filter(|(_, peer)| peer.device.as_deref() == Some(device))
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            state.remove(&id);
        }
    }

    fn handle(&self, id: &str, text: &str) {
        let mut state = self.state();
        let Some(address) = state.peers.get(id).map(|peer| peer.address) else {
            return;
        };
        // Tries from unknown addresses are counted together.
        let address = address.unwrap_or(Ipv6Addr::UNSPECIFIED.into());
        let problem =
            |code: &str, message: &str| json!({"type": "error", "code": code, "message": message});
        let too_many = || {
            problem(
                "too_many_attempts",
                "Too many tries. Wait a minute and try again.",
            )
        };
        let answer = match serde_json::from_str(text) {
            Ok(Request::Hello { name, rooms }) => {
                let valid = rooms.len() <= MAX_ROOMS
                    && rooms.iter().all(|room| {
                        (16..=128).contains(&room.len()) && !room.contains(char::is_control)
                    });
                if !valid {
                    problem("invalid", "Those rooms cannot be used.")
                } else if state.hello(id, &name, rooms, self.home) {
                    return;
                } else {
                    problem("invalid", "Too many devices share this link.")
                }
            }
            Ok(Request::CreateCode) => {
                // Counts every new code, so nobody can fill up the numbers.
                match self.new_codes.limit(address, || None::<()>) {
                    Ok(_) => {
                        let (code, room) = state.create_code(id);
                        json!({"type": "code", "code": code, "room": room})
                    }
                    Err(_) => too_many(),
                }
            }
            Ok(Request::UseCode { code }) => {
                let attempt = || state.use_code(code.trim());
                match self.wrong_codes.limit(address, attempt) {
                    Ok(Some(room)) => json!({"type": "codeAccepted", "room": room}),
                    Ok(None) => problem("wrong_code", "That code is wrong or has expired."),
                    Err(_) => too_many(),
                }
            }
            Ok(Request::Signal { to, data }) => {
                if state.share_a_group(id, &to) {
                    state.send(&to, json!({"type": "signal", "from": id, "data": data}));
                }
                return;
            }
            Err(_) => problem("invalid", "That message was not understood."),
        };
        state.send(id, answer);
    }
}

impl State {
    /// Puts a device in its rooms and tells everyone concerned. False if a room was full.
    fn hello(&mut self, id: &str, name: &str, rooms: Vec<String>, home: bool) -> bool {
        let Some(peer) = self.peers.get_mut(id) else {
            return true;
        };
        peer.name = clean_device_name(name);
        self.turns += 1;
        peer.turn = self.turns;
        let near = match (home, peer.address) {
            (true, _) => Some(Group::Near(None)),
            (false, Some(address)) => Some(Group::Near(Some(network_of(address)))),
            (false, None) => None,
        };
        let old = std::mem::take(&mut peer.groups);
        for group in &old {
            self.leave(group, id);
        }
        let mut wanted: Vec<Group> = rooms.into_iter().map(Group::Room).collect();
        wanted.extend(near);
        let mut fits = true;
        let mut joined = Vec::new();
        for group in wanted {
            let members = self.groups.entry(group.clone()).or_default();
            if members.contains(id) {
                continue;
            }
            if members.len() >= MAX_GROUP {
                fits &= matches!(group, Group::Near(_));
                continue;
            }
            members.insert(id.to_string());
            joined.push(group);
        }
        let mut concerned = self.members_of(&old);
        concerned.extend(self.members_of(&joined));
        concerned.insert(id.to_string());
        if let Some(peer) = self.peers.get_mut(id) {
            peer.groups = joined;
        }
        self.tell(concerned);
        fits
    }

    fn remove(&mut self, id: &str) {
        let Some(peer) = self.peers.remove(id) else {
            return;
        };
        for group in &peer.groups {
            self.leave(group, id);
        }
        self.tell(self.members_of(&peer.groups));
    }

    fn leave(&mut self, group: &Group, id: &str) {
        if let Some(members) = self.groups.get_mut(group) {
            members.remove(id);
            if members.is_empty() {
                self.groups.remove(group);
            }
        }
    }

    fn members_of(&self, groups: &[Group]) -> HashSet<String> {
        let members = groups.iter().filter_map(|group| self.groups.get(group));
        members.flatten().cloned().collect()
    }

    fn share_a_group(&self, a: &str, b: &str) -> bool {
        let Some(peer) = self.peers.get(a) else {
            return false;
        };
        a != b
            && peer
                .groups
                .iter()
                .any(|group| self.groups.get(group).is_some_and(|m| m.contains(b)))
    }

    /// Lets devices know that the others they can reach may have changed.
    fn tell(&self, ids: HashSet<String>) {
        for id in ids {
            if let Some(peer) = self.peers.get(&id) {
                peer.others_changed.send_replace(());
            }
        }
    }

    fn list_for(&self, id: &str, home: bool) -> Option<Utf8Bytes> {
        let mut others: Vec<PeerInfo> = self
            .members_of(&self.peers.get(id)?.groups)
            .iter()
            .filter(|other| *other != id)
            .filter_map(|other| self.info(id, other, home))
            .collect();
        others.sort_by_key(|other| {
            let turn = other.device.map(|_| Reverse(self.peers[other.id].turn));
            (other.device, turn, other.name, other.id)
        });
        Some(json!({"type": "peers", "peers": others}).to_string().into())
    }

    /// `other` as `viewer` may see it: only rooms both are in.
    fn info(&self, viewer: &str, other: &str, home: bool) -> Option<PeerInfo<'_>> {
        let (id, peer) = self.peers.get_key_value(other)?;
        let mut info = PeerInfo {
            id,
            name: &peer.name,
            device: peer.device.as_deref(),
            rooms: Vec::new(),
            nearby: false,
            address: peer.address.filter(|address| home && is_private(*address)),
        };
        for group in &peer.groups {
            if !self.groups.get(group).is_some_and(|m| m.contains(viewer)) {
                continue;
            }
            match group {
                Group::Room(room) => info.rooms.push(room),
                Group::Near(_) => info.nearby = true,
            }
        }
        Some(info)
    }

    fn send(&mut self, id: &str, message: Value) {
        let Some(peer) = self.peers.get_mut(id) else {
            return;
        };
        let text = Utf8Bytes::from(message.to_string());
        let bytes = u32::try_from(text.len()).unwrap_or(u32::MAX);
        match peer.room_left.clone().try_acquire_many_owned(bytes) {
            Ok(_bytes) => {
                let _ = peer.outbox.send(Waiting { text, _bytes });
            }
            // Its connection notices that the outbox is gone, and cleans up.
            Err(_) => peer.outbox = mpsc::unbounded_channel().0,
        }
    }

    fn create_code(&mut self, creator: &str) -> (String, String) {
        let now = Instant::now();
        self.codes
            .retain(|_, code| code.expires > now && code.creator != creator);
        let code = loop {
            let code = secret::pin();
            if !self.codes.contains_key(&code) {
                break code;
            }
        };
        let room = secret::token();
        self.codes.insert(
            code.clone(),
            Code {
                room: room.clone(),
                creator: creator.to_string(),
                expires: now + CODE_LIFE,
            },
        );
        (code, room)
    }

    fn use_code(&mut self, code: &str) -> Option<String> {
        let code = self.codes.remove(code)?;
        (code.expires > Instant::now()).then_some(code.room)
    }
}

/// One connection. Leaves its rooms when dropped, however it ends.
struct Member {
    id: String,
    introductions: Arc<Introductions>,
}

impl Drop for Member {
    fn drop(&mut self) {
        self.introductions.state().remove(&self.id);
    }
}

impl Member {
    async fn talk(
        self,
        mut socket: WebSocket,
        mut messages: mpsc::UnboundedReceiver<Waiting>,
        mut changes: watch::Receiver<()>,
    ) {
        let Some(address) = self
            .introductions
            .state()
            .peers
            .get(&self.id)
            .map(|p| p.address)
        else {
            return;
        };
        let welcome = json!({"type": "welcome", "id": self.id, "address": address});
        if !send(&mut socket, Message::Text(welcome.to_string().into())).await {
            return;
        }
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut allowance = Allowance::new();
        let mut last_heard = Instant::now();
        let mut last_list = Utf8Bytes::default();
        loop {
            tokio::select! {
                change = changes.changed() => {
                    if change.is_err() || !self.send_list(&mut socket, &mut last_list).await {
                        return;
                    }
                }
                message = messages.recv() => {
                    let Some(message) = message else { return };
                    // Devices only listen to others that are on their list.
                    let list_is_old = changes.has_changed().unwrap_or(false);
                    changes.mark_unchanged();
                    if list_is_old && !self.send_list(&mut socket, &mut last_list).await
                        || !send(&mut socket, Message::Text(message.text.clone())).await
                    {
                        return;
                    }
                }
                message = socket.recv() => {
                    let Some(Ok(message)) = message else { return };
                    last_heard = Instant::now();
                    if let Message::Text(text) = message {
                        self.introductions.handle(&self.id, &text);
                    }
                    allowance.spend().await;
                }
                _ = ping.tick() => {
                    if last_heard.elapsed() > SILENCE_LIMIT
                        || !send(&mut socket, Message::Ping(Default::default())).await
                    {
                        return;
                    }
                }
            }
        }
    }

    /// Sends the others this device can reach, unless it knows them already.
    async fn send_list(&self, socket: &mut WebSocket, last: &mut Utf8Bytes) -> bool {
        let introductions = &self.introductions;
        let list = introductions.state().list_for(&self.id, introductions.home);
        match list {
            Some(list) if list != *last => {
                *last = list.clone();
                send(socket, Message::Text(list)).await
            }
            Some(_) => true,
            None => false,
        }
    }
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(timeout(PING_EVERY, socket.send(message)).await, Ok(Ok(())))
}

/// Slows down a device that sends too much, by reading from it less often.
struct Allowance {
    left: u32,
    since: Instant,
}

impl Allowance {
    fn new() -> Self {
        Self {
            left: MESSAGE_BURST,
            since: Instant::now(),
        }
    }

    async fn spend(&mut self) {
        let earned = (self.since.elapsed().as_millis() / MESSAGE_PAUSE.as_millis()) as u32;
        self.left = self.left.saturating_add(earned).min(MESSAGE_BURST);
        self.since += MESSAGE_PAUSE * earned;
        if self.left == 0 {
            tokio::time::sleep(MESSAGE_PAUSE).await;
        } else {
            self.left -= 1;
        }
    }
}

fn is_private(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_unique_local() || v6.is_unicast_link_local(),
    }
}
