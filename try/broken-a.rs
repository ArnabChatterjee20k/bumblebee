//! Addresses of this computer, and accepting connections with or without TLS.

use std::convert::Infallible;
use std::fs;
use std::future::Future;
use std::io::{self, ErrorKind, IoSlice};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::Path;
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::task::{Context as Task, Poll, ready};
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::extract::{ConnectInfo, Request};
use axum::serve::Listener;
use bumblebee_core::Computer;
use hyper::header::{self, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{ServerConfig, crypto};
use tokio_rustls::server::TlsStream;

use crate::ongoing::{Ends, ended};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a connection may take to send the start of a request, and stay open between requests.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// How long the rest of a download may wait in the system for a browser that reads nothing.
const DOWNLOAD_PAUSE: Duration = Duration::from_secs(60 * 60);
/// Browsers close a connection at once when they have read an answer that ends it.
const CLOSING: Duration = Duration::from_secs(5);
/// How long it takes at most to learn that data was refused.
const REFUSAL: Duration = Duration::from_secs(1);
/// Open downloads get this long to finish after Ctrl-C.
const GOODBYE: Duration = Duration::from_secs(2);

/// Addresses other devices on the network can use, the most likely one first.
pub fn local_addresses() -> Vec<Ipv4Addr> {
    let mut addresses: Vec<Ipv4Addr> = default_route_address().into_iter().collect();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        if let IpAddr::V4(address) = interface.ip()
            && address.is_private()
            && !addresses.contains(&address)
        {
            addresses.push(address);
        }
    }
    addresses
}

/// Connecting a UDP socket sends nothing, but makes the system choose the outgoing address.
fn default_route_address() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(address) if !address.is_loopback() && !address.is_unspecified() => Some(address),
        _ => None,
    }
}

pub fn computer_name() -> String {
    let name = hostname::get().unwrap_or_default();
    let name = name.to_string_lossy();
    match name.trim_end_matches(".local") {
        "" => "computer".to_string(),
        name => name.to_string(),
    }
}

const TLS_SETTING: &str = "tls";

pub fn tls(computer: &Computer, private_dir: &Path) -> anyhow::Result<TlsAcceptor> {
    let pem = certificate(computer, private_dir)?;
    let cert = CertificateDer::from_pem_slice(pem.as_bytes())?;
    let key = PrivateKeyDer::from_pem_slice(pem.as_bytes())?;
    // Deprecated for lacking post-quantum algorithms. The alternative needs a C toolchain
    // that is hard to come by on some systems.
    #[allow(deprecated)]
    let provider = Arc::new(crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// This computer's certificate and its key, made the first time. It is kept so that browsers that
/// were told to accept it stay satisfied. Earlier versions had one in each save folder,
/// `private_dir`.
fn certificate(computer: &Computer, private_dir: &Path) -> anyhow::Result<String> {
    if let Some(pem) = computer.setting(TLS_SETTING)? {
        return Ok(pem);
    }
    let read = |name| fs::read_to_string(private_dir.join(name));
    let pem = match (read("tls-cert.pem"), read("tls-key.pem")) {
        (Ok(cert), Ok(key)) => format!("{cert}\n{key}"),
        _ => make_certificate()?,
    };
    Ok(computer.setting_or(TLS_SETTING, &pem)?)
}

fn make_certificate() -> anyhow::Result<String> {
    let mut names = vec![
        "localhost".into(),
        "bumblebee.local".into(),
        "127.0.0.1".into(),
    ];
    names.extend(local_addresses().iter().map(ToString::to_string));
    let made = rcgen::generate_simple_self_signed(names).context("cannot make a certificate")?;
    Ok(format!(
        "{}\n{}",
        made.cert.pem(),
        made.signing_key.serialize_pem()
    ))
}

/// Serves until `stop` resolves, then gives open requests a moment to finish.
pub async fn serve(
    mut listener: TcpListener,
    tls: Option<TlsAcceptor>,
    routes: Router,
    stop: impl Future<Output = ()>,
) {
    let routes = TowerToHyperService::new(routes);
    let (stopping, _) = watch::channel(());
    let mut stop = pin!(stop);
    loop {
        // This `accept` waits a moment and goes on when the system has no room for more.
        let (stream, from) = tokio::select! {
            connection = Listener::accept(&mut listener) => connection,
            () = &mut stop => break,
        };
        let _ = stream.set_nodelay(true);
        let (tls, routes, stopped) = (tls.clone(), routes.clone(), stopping.subscribe());
        // On its own, so a slow visitor does not hold up the others.
        tokio::spawn(async move {
            match tls {
                None => talk(stream, from, routes, stopped).await,
                Some(tls) => {
                    if let Ok(Ok(stream)) = timeout(HANDSHAKE_TIMEOUT, tls.accept(stream)).await {
                        talk(stream, from, routes, stopped).await;
                    }
                }
            }
        });
    }
    drop(listener);
    let _ = stopping.send(());
    let _ = timeout(GOODBYE, stopping.closed()).await;
}

/// Answers the requests of one connection. `axum::serve` would do, but it waits for them forever.
async fn talk(
    stream: impl Connection,
    from: SocketAddr,
    routes: TowerToHyperService<Router>,
    mut stopped: watch::Receiver<()>,
) {
    let slow = watch::Sender::new(None);
    let mut removed = pin!(removed(slow.subscribe()));
    let stream = Patient {
        stream: Some(stream),
        slow: slow.clone(),
        sent: false,
    };
    let answer = service_fn(move |mut request: Request<_>| {
        request.extensions_mut().insert(ConnectInfo(from));
        let (answer, slow) = (routes.call(request), slow.clone());
        async move {
            let mut answer = answer.await?;
            if let Some(taken) = answer.extensions_mut().remove::<TakesItsTime>() {
                let ends = answer.extensions_mut().remove::<Ends>();
                slow.send_replace(Some(Slow { taken, ends }));
                // The browser closes the connection when it has read all of it.
                let close = HeaderValue::from_static("close");
                answer.headers_mut().insert(header::CONNECTION, close);
            }
            Ok::<_, Infallible>(answer)
        }
    });
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(REQUEST_TIMEOUT)
        .serve_connection(TokioIo::new(stream), answer)
        .with_upgrades();
    // Visitors that leave in the middle are nothing special.
    let mut connection = pin!(connection);
    tokio::select! {
        _ = &mut connection => {}
        // Also when it waits for a browser that reads nothing.
        () = &mut removed => {}
        _ = stopped.changed() => {
            connection.as_mut().graceful_shutdown();
            let _ = connection.await;
        }
    }
}

/// Goes with answers that a browser may read slowly, such as a download that was paused. The function
/// is called when the browser has taken all that was sent.
#[derive(Clone)]
pub struct TakesItsTime(pub Arc<dyn Fn() + Send + Sync>);

#[derive(Clone)]
struct Slow {
    taken: TakesItsTime,
    ends: Option<Ends>,
}

/// Resolves when the device that downloads over this connection was removed.
async fn removed(mut slow: watch::Receiver<Option<Slow>>) {
    let slow = slow
        .wait_for(Option::is_some)
        .await
        .map(|slow| slow.clone());
    ended(slow.ok().flatten().and_then(|slow| slow.ends)).await;
}

/// What `Patient` needs to know about a connection, with TLS or without.
trait Connection: AsyncRead + AsyncWrite + Unpin + Send + 'static {
    fn socket(&self) -> &TcpStream;
}

impl Connection for TcpStream {
    fn socket(&self) -> &TcpStream {
        self
    }
}

impl Connection for TlsStream<TcpStream> {
    fn socket(&self) -> &TcpStream {
        self.get_ref().0
    }
}

/// Keeps the connection after a download until the browser has closed it, and so has all of it.
///
/// The end of a file is still in the system when the server is done with it. A closed connection
/// that nobody reads from is given up by the system after some minutes, and the end would be lost.
struct Patient<S: Connection> {
    /// `None` only while dropping.
    stream: Option<S>,
    slow: watch::Sender<Option<Slow>>,
    /// Everything was given to the system, without an error.
    sent: bool,
}

impl<S: Connection> Patient<S> {
    fn stream(self: Pin<&mut Self>) -> Pin<&mut S> {
        Pin::new(self.get_mut().stream.as_mut().expect("is not dropped yet"))
    }
}

impl<S: Connection> Drop for Patient<S> {
    fn drop(&mut self) {
        let Some(mut stream) = self.stream.take() else {
            return;
        };
        let Some(Slow { taken, ends }) = self.slow.borrow().clone() else {
            return;
        };
        if ends.as_ref().is_some_and(Ends::is_over) {
            return drop_what_waits(&stream);
        }
        if !self.sent {
            return;
        }
        // There is none when the program is ending.
        let Ok(runtime) = Handle::try_current() else {
            return;
        };
        runtime.spawn(timeout(DOWNLOAD_PAUSE, async move {
            tokio::select! {
                read = is_read(&mut stream) => if read.is_ok() {
                    taken.0();
                },
                () = ended(ends.filter(|_| false)) => drop_what_waits(&stream),
            }
        }));
    }
}

/// Resolves when the browser has read everything. An error when it left early.
async fn is_read(stream: &mut impl Connection) -> io::Result<()> {
    // The answer said that the connection ends with it. Those who wait for the server to begin are
    // told a little later.
    if let Ok(result) = timeout(CLOSING, closed(stream)).await {
        result?;
    } else {
        stream.shutdown().await?;
        closed(stream).await?;
    }
    // Someone who left early closes it too, and then the system refuses what arrives.
    sleep(REFUSAL).await;
    stream.socket().take_error()?.map_or(Ok(()), Err)
}

/// The system holds several megabytes ready, and would still send them.
fn drop_what_waits(stream: &impl Connection) {
    let _ = stream.socket().set_zero_linger();
}

/// Resolves when the other side has closed the connection. An error when it was cut.
async fn closed(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<()> {
    let mut ignored = [0; 1024];
    loop {
        match stream.read(&mut ignored).await {
            Ok(0) => return Ok(()),
            // With TLS some browsers don't say goodbye.
            Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(()),
            read => read?,
        };
    }
}

impl<S: Connection> AsyncRead for Patient<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        task: &mut Task<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.stream().poll_read(task, buffer)
    }
}

impl<S: Connection> AsyncWrite for Patient<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        task: &mut Task<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.stream().poll_write(task, data)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        task: &mut Task<'_>,
        data: &[IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.stream().poll_write_vectored(task, data)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.as_ref().is_some_and(S::is_write_vectored)
    }

    fn poll_flush(self: Pin<&mut Self>, task: &mut Task<'_>) -> Poll<io::Result<()>> {
        self.stream().poll_flush(task)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, task: &mut Task<'_>) -> Poll<io::Result<()>> {
        if self.slow.borrow().is_none() {
            return self.stream().poll_shutdown(task);
        }
        // The browser closes it first; see `drop`.
        let flushed = ready!(self.as_mut().stream().poll_flush(task));
        self.sent = flushed.is_ok();
        Poll::Ready(flushed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_certificate_stays_the_same_in_every_save_folder() {
        let (config, old, new) = (
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
        );
        fs::write(old.path().join("tls-cert.pem"), "the old").unwrap();
        fs::write(old.path().join("tls-key.pem"), "one").unwrap();
        let computer = Computer::open(config.path()).unwrap();
        for folder in [old.path(), new.path()] {
            assert_eq!(certificate(&computer, folder).unwrap(), "the old\none");
        }
        let computer = Computer::open(new.path()).unwrap();
        tls(&computer, new.path()).unwrap();
        let made = certificate(&computer, new.path()).unwrap();
        tls(&computer, new.path()).unwrap();
        assert_eq!(certificate(&computer, new.path()).unwrap(), made);
    }
}
