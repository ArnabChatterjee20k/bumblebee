//! Whether bumblebee answers at an address that someone typed. A page may not ask another server
//! itself, so it asks this one.
//!
//! This must not become a way to look around in the network. So it only asks private addresses for
//! what every bumblebee tells anyone, says nothing but yes or no, and is not quicker with a no
//! when a computer or a port is there.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

use axum::body::{self, Body};
use hyper::client::conn::http1;
use hyper::{Request, StatusCode, header};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep_until, timeout_at};

/// Long enough for a busy computer on slow Wi-Fi, short enough to wait for.
const PATIENCE: Duration = Duration::from_secs(3);
const MAX_ANSWER: usize = 4096;

/// Reads an address like `http://192.168.1.5:7878`. `None` for anything that may not be asked:
/// names, because they can lead anywhere, https, and addresses outside of private networks.
pub fn parse(address: &str) -> Option<SocketAddrV4> {
    let host = address.strip_prefix("http://")?;
    let host = host.strip_suffix('/').unwrap_or(host);
    let on_port_80 = |ip: Ipv4Addr| SocketAddrV4::new(ip, 80);
    let address = host.parse().or_else(|_| host.parse().map(on_port_80));
    address.ok().filter(|a| a.ip().is_private() && a.port() > 0)
}

pub async fn answers(address: SocketAddrV4) -> bool {
    let end = Instant::now() + PATIENCE;
    if timeout_at(end, ask(address)).await == Ok(Some(())) {
        return true;
    }
    sleep_until(end).await;
    false
}

/// `None` when nothing is there, or something else than bumblebee.
async fn ask(address: SocketAddrV4) -> Option<()> {
    let stream = TcpStream::connect(address).await.ok()?;
    let (mut requests, connection) = http1::handshake(TokioIo::new(stream)).await.ok()?;
    let request = Request::get("/api/info")
        .header(header::HOST, address.to_string())
        .body(Body::empty())
        .ok()?;
    let answer = async {
        // Going elsewhere because the answer says so is not possible here.
        let answer = requests.send_request(request).await.ok()?;
        if answer.status() != StatusCode::OK {
            return None;
        }
        let answer = body::to_bytes(Body::new(answer.into_body()), MAX_ANSWER).await;
        serde_json::from_slice::<Info>(&answer.ok()?).ok()
    };
    // The connection has to be driven while waiting, and ends with this.
    let mut connection = std::pin::pin!(connection);
    let mut answer = std::pin::pin!(answer);
    let info = tokio::select! {
        biased;
        info = &mut answer => info,
        _ = &mut connection => answer.await,
    }?;
    (info.mode == "server").then_some(())
}

/// What only bumblebee answers like this.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    mode: String,
    #[serde(rename = "name")]
    _name: String,
    #[serde(rename = "version")]
    _version: String,
    #[serde(rename = "pinRequired")]
    _pin_required: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_private_addresses_may_be_asked() {
        for (text, address) in [
            ("http://192.168.1.5:7878", "192.168.1.5:7878"),
            ("http://10.0.0.1:1/", "10.0.0.1:1"),
            ("http://172.31.0.1", "172.31.0.1:80"),
        ] {
            assert_eq!(parse(text), Some(address.parse().unwrap()), "{text}");
        }
        for text in [
            "",
            "192.168.1.5:7878",
            "https://192.168.1.5:7878",
            "file:///etc/passwd",
            "http://127.0.0.1:7878",
            "http://0.0.0.0:7878",
            "http://169.254.169.254",
            "http://172.32.0.1",
            "http://8.8.8.8",
            "http://255.255.255.255",
            "http://192.168.1.5:0",
            "http://192.168.1.5:99999",
            "http://192.168.1.5:7878/api/state",
            "http://192.168.1.5:7878//",
            "http://me@192.168.1.5:7878",
            "http://192.168.1.5\r\nX: y",
            "http://192.168.257",
            "http://3232235781",
            "http://0300.0250.1.5",
            "http://localhost:7878",
            "http://office-pc.local:7878",
            "http://[::1]:7878",
            "http://[::ffff:192.168.1.5]:7878",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }
}
