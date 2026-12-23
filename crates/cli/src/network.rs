//! Addresses of this computer, and accepting connections with or without TLS.

use std::convert::Infallible;
use std::fs;
use std::future::Future;
use std::io::{self, IoSlice};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::Path;
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context as Task, Poll};
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::extract::{ConnectInfo, Request};
use axum::serve::Listener;
use bumblebee_core::Computer;
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpListener;
use tokio::runtime::Handle;
use tokio::sync::watch;
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{ServerConfig, crypto};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a connection may take to send the start of a request, and stay open between requests.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// How long the rest of a download may wait in the system for a browser that reads nothing.
const DOWNLOAD_PAUSE: Duration = Duration::from_secs(60 * 60);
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
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    from: SocketAddr,
    routes: TowerToHyperService<Router>,
    mut stopped: watch::Receiver<()>,
) {
    let patient = Arc::new(AtomicBool::new(false));
    let stream = Patient {
        stream: Some(stream),
        patient: patient.clone(),
    };
    let answer = service_fn(move |mut request: Request<_>| {
        request.extensions_mut().insert(ConnectInfo(from));
        let (answer, patient) = (routes.call(request), patient.clone());
        async move {
            let answer = answer.await?;
            if answer.extensions().get::<TakesItsTime>().is_some() {
                patient.store(true, Ordering::Relaxed);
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
        _ = stopped.changed() => {
            connection.as_mut().graceful_shutdown();
            let _ = connection.await;
        }
    }
}

/// Marks answers that a browser may read slowly, such as a download that was paused.
#[derive(Clone, Copy)]
pub struct TakesItsTime;

/// Keeps the connection after a download until the browser has closed it too.
///
/// The end of a file is still in the system when the server is done with it. A closed connection
/// that nobody reads from is given up by the system after some minutes, and the end would be lost.
struct Patient<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> {
    /// `None` only while dropping.
    stream: Option<S>,
    patient: Arc<AtomicBool>,
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> Patient<S> {
    fn stream(self: Pin<&mut Self>) -> Pin<&mut S> {
        Pin::new(self.get_mut().stream.as_mut().expect("is not dropped yet"))
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> Drop for Patient<S> {
    fn drop(&mut self) {
        let Some(mut stream) = self.stream.take() else {
            return;
        };
        if !self.patient.load(Ordering::Relaxed) {
            return;
        }
        // There is none when the program is ending.
        let Ok(runtime) = Handle::try_current() else {
            return;
        };
        runtime.spawn(timeout(DOWNLOAD_PAUSE, async move {
            // Tells the browser that nothing follows, so that it closes its side when it has read all.
            stream.shutdown().await?;
            let mut ignored = [0; 1024];
            while stream.read(&mut ignored).await? > 0 {}
            io::Result::Ok(())
        }));
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncRead for Patient<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        task: &mut Task<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.stream().poll_read(task, buffer)
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncWrite for Patient<S> {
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

    fn poll_shutdown(self: Pin<&mut Self>, task: &mut Task<'_>) -> Poll<io::Result<()>> {
        self.stream().poll_shutdown(task)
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
