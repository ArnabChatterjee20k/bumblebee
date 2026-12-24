//! Lets `bumblebee send` hand its files to the server that already runs for the same folder.
//!
//! The server listens on a port that only this computer can reach, and writes where, together with
//! a secret, into a file only for its user. Files stay offered while the connection of `send` is open,
//! so they also go away when `send` is killed.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::serve::Listener;
use bumblebee_core::secret;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::task::{JoinHandle, spawn_blocking};
use tokio::time::timeout;

use crate::event::Event;
use crate::http::{Invitation, Offer, Server};
use crate::save_folder;

/// In the settings folder of the user. Has a file for each save folder with a running server. Not in
/// the save folder itself, because others can often read that, on Windows above all.
const FOLDER: &str = "running";
const PATIENCE: Duration = Duration::from_secs(10);
/// A server greets at once. Any other program that was given its old port does not.
const GREETING: &str = "bumblebee";
const GREETING_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_SECRET: u64 = 100;
/// More than a command line can hold.
const MAX_REQUEST: u64 = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Contact {
    address: SocketAddr,
    secret: String,
}

#[derive(Serialize, Deserialize)]
struct Request {
    paths: Vec<PathBuf>,
    /// The files must not travel unencrypted.
    tls: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Answer {
    Offered(Invitation, Offer),
    Refused(String),
}

/// What the server says afterwards.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum News {
    /// A line for the terminal about these files.
    Line(String),
    InvitationChanged(Invitation),
    /// Someone removed the files on the page.
    Removed(String),
}

/// Accepts files until dropped.
pub struct Control {
    file: PathBuf,
    listening: JoinHandle<()>,
}

impl Drop for Control {
    fn drop(&mut self) {
        self.listening.abort();
        let _ = fs::remove_file(&self.file);
    }
}

/// Lets `send` find `server`, which saves in `save_dir`.
pub async fn listen(server: Arc<Server>, save_dir: &Path) -> io::Result<Control> {
    let mut listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let contact = Contact {
        address: listener.local_addr()?,
        secret: secret::token(),
    };
    let file = contact_file(save_dir)?;
    if let Some(folder) = file.parent() {
        create_privately(folder)?;
    }
    write_privately(&file, &serde_json::to_string(&contact)?)?;
    let secret: Arc<str> = contact.secret.into();
    let listening = tokio::spawn(async move {
        loop {
            let (stream, _) = Listener::accept(&mut listener).await;
            tokio::spawn(take_over(stream, secret.clone(), server.clone()));
        }
    });
    Ok(Control { file, listening })
}

fn contact_file(save_dir: &Path) -> io::Result<PathBuf> {
    let settings = save_folder::settings()
        .ok_or_else(|| io::Error::other("there is no folder for your settings"))?;
    // The same however the folder was typed.
    let save_dir = format!("{:?}", fs::canonicalize(save_dir)?);
    Ok(settings.join(FOLDER).join(secret::hash(&save_dir)))
}

fn create_privately(folder: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

fn write_privately(file: &Path, text: &str) -> io::Result<()> {
    // Left behind by a server that was killed.
    if let Err(error) = fs::remove_file(file)
        && error.kind() != io::ErrorKind::NotFound
    {
        return Err(error);
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(text.as_bytes())
}

/// The server's side of one `send`.
async fn take_over(stream: TcpStream, secret: Arc<str>, server: Arc<Server>) {
    let mut stream = BufReader::new(stream);
    let request = timeout(PATIENCE, read_request(&mut stream, &secret)).await;
    let Ok(Some(Request { paths, tls })) = request else {
        return;
    };
    if tls && !server.is_encrypted() {
        let why = "bumblebee is already running for this folder without --tls. Stop it first, or use another folder with --dir";
        let _ = write_line(&mut stream, &Answer::Refused(why.into())).await;
        return;
    }
    let events = server.events();
    let offering = {
        let server = server.clone();
        spawn_blocking(move || Ok((server.invitation()?, server.offer(&paths)?))).await
    };
    let (invitation, offer) = match offering {
        Ok(Ok(offered)) => offered,
        Ok(Err(error)) => {
            let error: bumblebee_core::Error = error;
            let _ = write_line(&mut stream, &Answer::Refused(error.to_string())).await;
            return;
        }
        Err(_) => return,
    };
    let answer = Answer::Offered(invitation.clone(), offer.clone());
    if write_line(&mut stream, &answer).await.is_ok() {
        pass_on_news(&mut stream, events, &server, &offer.id, invitation).await;
    }
    let _ = spawn_blocking(move || server.withdraw(&offer)).await;
}

/// Until `send` is gone or has nothing more to offer.
async fn pass_on_news(
    stream: &mut BufReader<TcpStream>,
    mut events: broadcast::Receiver<Event>,
    server: &Arc<Server>,
    offer: &str,
    mut shown: Invitation,
) {
    loop {
        let event = tokio::select! {
            // It says nothing more, so anything but silence is the end.
            _ = stream.read_u8() => return,
            event = events.recv() => event,
        };
        let news = match &event {
            Ok(event @ Event::Downloaded { transfer, .. }) if transfer == offer => {
                News::Line(event.to_string())
            }
            Ok(event @ Event::Removed { transfer, .. }) if transfer == offer => {
                News::Removed(event.to_string())
            }
            Ok(Event::InvitationChanged) | Err(RecvError::Lagged(_)) => {
                let server = server.clone();
                let now = spawn_blocking(move || server.invitation()).await;
                match now {
                    Ok(Ok(now)) if now != shown => shown = now,
                    _ => continue,
                }
                News::InvitationChanged(shown.clone())
            }
            Ok(_) => continue,
            Err(RecvError::Closed) => return,
        };
        let removed = matches!(news, News::Removed(_));
        if write_line(stream, &news).await.is_err() || removed {
            return;
        }
    }
}

/// `None` unless it starts with the secret.
async fn read_request(stream: &mut BufReader<TcpStream>, secret: &str) -> Option<Request> {
    let given = read_line(stream, MAX_SECRET).await?;
    if !secret::matches(&given, secret) {
        return None;
    }
    let greeting = format!("{GREETING}\n");
    stream.write_all(greeting.as_bytes()).await.ok()?;
    serde_json::from_str(&read_line(stream, MAX_REQUEST).await?).ok()
}

/// Files that a running server offers for us.
pub struct HandedOver {
    pub invitation: Invitation,
    pub offer: Offer,
    connection: BufReader<TcpStream>,
}

impl HandedOver {
    /// `None` when the server has stopped. Dropping this takes the files back.
    pub async fn news(&mut self) -> Option<News> {
        let line = read_line(&mut self.connection, u64::MAX).await?;
        serde_json::from_str(&line).ok()
    }
}

/// Asks the server that saves in `save_dir` to offer `paths`. `None` if it cannot be reached.
pub async fn hand_over(
    save_dir: &Path,
    paths: &[PathBuf],
    tls: bool,
) -> anyhow::Result<Option<HandedOver>> {
    let paths = paths.iter().map(std::path::absolute);
    let request = Request {
        paths: paths.collect::<io::Result<_>>()?,
        tls,
    };
    let request = serde_json::to_string(&request)?;
    let Some((answer, connection)) = ask(save_dir, &request).await else {
        return Ok(None);
    };
    match answer {
        Answer::Offered(invitation, offer) => Ok(Some(HandedOver {
            invitation,
            offer,
            connection,
        })),
        Answer::Refused(why) => Err(anyhow::Error::msg(why)),
    }
}

async fn ask(save_dir: &Path, request: &str) -> Option<(Answer, BufReader<TcpStream>)> {
    let contact = fs::read_to_string(contact_file(save_dir).ok()?).ok()?;
    let contact: Contact = serde_json::from_str(&contact).ok()?;
    let greeted = timeout(GREETING_TIMEOUT, greet(&contact)).await;
    let mut stream = greeted.ok()??;
    let message = format!("{request}\n");
    stream.write_all(message.as_bytes()).await.ok()?;
    // Large folders take a while to look through.
    let answer = read_line(&mut stream, u64::MAX).await?;
    Some((serde_json::from_str(&answer).ok()?, stream))
}

/// A connection to the server, or `None` if something else is there.
async fn greet(contact: &Contact) -> Option<BufReader<TcpStream>> {
    let mut stream = BufReader::new(TcpStream::connect(contact.address).await.ok()?);
    let secret = format!("{}\n", contact.secret);
    stream.write_all(secret.as_bytes()).await.ok()?;
    let greeting = read_line(&mut stream, GREETING.len() as u64 + 1).await?;
    (greeting == GREETING).then_some(stream)
}

async fn read_line(stream: &mut (impl AsyncBufRead + Unpin), limit: u64) -> Option<String> {
    let mut line = String::new();
    stream.take(limit).read_line(&mut line).await.ok()?;
    line.strip_suffix('\n').map(str::to_string)
}

async fn write_line(stream: &mut BufReader<TcpStream>, answer: &impl Serialize) -> io::Result<()> {
    let line = serde_json::to_string(answer)? + "\n";
    stream.write_all(line.as_bytes()).await
}
