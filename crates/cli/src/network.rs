//! Addresses of this computer, and accepting connections with or without TLS.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use std::{fs, io};

use anyhow::Context;
use axum::Router;
use axum::serve::{Listener, ListenerExt};
use bumblebee_core::Computer;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{ServerConfig, crypto};
use tokio_rustls::{TlsAcceptor, server::TlsStream};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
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

struct TlsListener {
    ready: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    address: SocketAddr,
}

impl TlsListener {
    fn new(mut listener: TcpListener, acceptor: TlsAcceptor) -> io::Result<Self> {
        let address = listener.local_addr()?;
        let (sender, ready) = mpsc::channel(16);
        tokio::spawn(async move {
            loop {
                let (stream, from) = Listener::accept(&mut listener).await;
                let _ = stream.set_nodelay(true);
                let (acceptor, sender) = (acceptor.clone(), sender.clone());
                // On its own, so a slow visitor does not hold up the others.
                tokio::spawn(async move {
                    let handshake = acceptor.accept(stream);
                    if let Ok(Ok(stream)) = tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake).await
                    {
                        let _ = sender.send((stream, from)).await;
                    }
                });
            }
        });
        Ok(Self { ready, address })
    }
}

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, SocketAddr) {
        match self.ready.recv().await {
            Some(connection) => connection,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok(self.address)
    }
}

/// Serves until `stop` resolves, then gives open requests a moment to finish.
pub async fn serve(
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
    routes: Router,
    stop: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let (stopping, stopped) = tokio::sync::oneshot::channel();
    let stop = async move {
        stop.await;
        let _ = stopping.send(());
    };
    let routes = routes.into_make_service_with_connect_info::<SocketAddr>();
    let serving = async {
        match tls {
            // `tap_io` is what lets axum pass on the address of the visitor.
            Some(tls) => {
                let listener = TlsListener::new(listener, tls)?.tap_io(|_| {});
                axum::serve(listener, routes)
                    .with_graceful_shutdown(stop)
                    .await
            }
            None => {
                let listener = listener.tap_io(|stream| {
                    let _ = stream.set_nodelay(true);
                });
                axum::serve(listener, routes)
                    .with_graceful_shutdown(stop)
                    .await
            }
        }
    };
    tokio::select! {
        result = serving => result,
        () = async {
            let _ = stopped.await;
            tokio::time::sleep(GOODBYE).await;
        } => Ok(()),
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
