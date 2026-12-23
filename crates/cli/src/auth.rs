//! Who may talk to the server: secrets, limits on guessing, and which sites may send requests.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::{Request, State};
use axum::http::uri::Authority;
use axum::http::{HeaderMap, Method, header};
use axum::middleware::Next;
use axum::response::Response;
use bumblebee_core::secret;

use crate::error::ApiError;
use crate::http::PinChoice;

const YEAR: u32 = 365 * 24 * 60 * 60;
/// Of one browser: one for each folder it was connected to with earlier versions.
const MAX_SESSIONS: usize = 20;
const MINUTE: Duration = Duration::from_secs(60);

/// Counts tries during the last minute, per address and in total.
pub struct Attempts {
    recent: Mutex<VecDeque<(Instant, IpAddr)>>,
    per_address: usize,
    total: usize,
}

impl Attempts {
    pub fn new(per_address: usize, total: usize) -> Self {
        Self {
            recent: Mutex::default(),
            per_address,
            total,
        }
    }

    /// Runs `attempt` and counts it unless it gives a result. `Err` holds the seconds to wait.
    /// Attempts take turns, so many at once cannot get past the limit.
    pub fn limit<T>(
        &self,
        address: IpAddr,
        attempt: impl FnOnce() -> Option<T>,
    ) -> Result<Option<T>, u64> {
        let address = network_of(address);
        let now = Instant::now();
        let mut recent = self.recent.lock().unwrap_or_else(PoisonError::into_inner);
        while recent
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= MINUTE)
        {
            recent.pop_front();
        }
        let own = recent.iter().filter(|(_, from)| *from == address);
        let blocking = if own.clone().count() >= self.per_address {
            own.min()
        } else if recent.len() >= self.total {
            recent.front()
        } else {
            None
        };
        if let Some((at, _)) = blocking {
            let wait = MINUTE.saturating_sub(now.duration_since(*at));
            return Err(wait.as_secs() + 1);
        }
        let result = attempt();
        if result.is_none() {
            recent.push_back((now, address));
        }
        Ok(result)
    }
}

/// One household or phone usually holds a whole IPv6 /64, so that counts as one address.
pub fn network_of(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(v6) => Ipv6Addr::from_bits(v6.to_bits() & !u128::from(u64::MAX)).into(),
        v4 => v4,
    }
}

/// What lets a new device in.
pub struct Access {
    pub choice: PinChoice,
    /// The PIN that `join` was made for.
    pub pin: Option<String>,
    /// In the QR code.
    pub join: String,
}

impl Access {
    pub fn new(choice: PinChoice, pin: Option<String>) -> Self {
        Self {
            choice,
            pin,
            join: join_token(),
        }
    }
}

/// 128 random bits.
pub fn link_token() -> String {
    secret::token()[..32].to_string()
}

/// 128 random bits as digits: they take up the least space in a QR code, and a smaller one fits more
/// terminal windows.
fn join_token() -> String {
    let bits = u128::from_str_radix(&link_token(), 16).expect("hex digits are a number");
    format!("{bits:039}")
}

pub fn check_pin(pin: &str) -> Result<(), ApiError> {
    let length = pin.chars().count();
    if !(4..=12).contains(&length) || pin.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ApiError::Invalid(
            "A PIN has 4 to 12 characters and no spaces.".into(),
        ));
    }
    Ok(())
}

/// The sessions a browser has with this computer, those with the `first` names in front. Earlier
/// versions named the cookie after the save folder, so other names count too.
pub fn sessions_of(headers: &HeaderMap, first: &[String], tls: bool) -> Vec<String> {
    let kind = cookie_name("", tls);
    let mut found: Vec<(usize, String)> = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .filter(|(name, _)| name.starts_with(&kind))
        .map(|(name, value)| {
            let place = first.iter().position(|known| known == name);
            (place.unwrap_or(first.len()), value.to_string())
        })
        .collect();
    found.sort_by_key(|(place, _)| *place);
    // Each is looked up, and a stranger may send thousands.
    found.truncate(MAX_SESSIONS);
    found.into_iter().map(|(_, session)| session).collect()
}

/// Browsers share cookies between all they reach under one name, so each computer has its own. They
/// also keep a cookie set over https from being used or replaced over http, so that has another.
pub fn cookie_name(server_id: &str, tls: bool) -> String {
    let kind = if tls { "secure_session" } else { "session" };
    format!("bumblebee_{kind}_{server_id}")
}

pub fn session_cookie(name: &str, session: &str, secure: bool) -> String {
    let secure = if secure { "; Secure" } else { "" };
    format!("{name}={session}; HttpOnly; SameSite=Strict; Path=/; Max-Age={YEAR}{secure}")
}

/// Stops other web sites from using a visitor's browser to reach this server: they may neither
/// change anything nor listen in on introductions.
pub async fn refuse_other_sites(request: Request, next: Next) -> Result<Response, ApiError> {
    let headers = request.headers();
    let harmless = matches!(*request.method(), Method::GET | Method::HEAD)
        && !headers.contains_key(header::UPGRADE);
    if !harmless && let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().ok().and_then(|o| o.split_once("://"));
        let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
        if !matches!((origin, host), (Some((_, from)), Some(to)) if from.eq_ignore_ascii_case(to)) {
            return Err(ApiError::Forbidden("This request came from another site."));
        }
    }
    Ok(next.run(request).await)
}

/// Stops a web site from pointing its own domain at this computer to get past the check above.
pub async fn refuse_unknown_hosts(
    State(computer): State<String>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let known = request
        .headers()
        .get(header::HOST)
        .and_then(|host| Authority::try_from(host.as_bytes()).ok())
        .is_some_and(|host| is_local_name(host.host(), &computer));
    if !known {
        return Err(ApiError::Forbidden(
            "Open bumblebee with this computer's address or name.",
        ));
    }
    Ok(next.run(request).await)
}

fn is_local_name(host: &str, computer: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let address = host.trim_start_matches('[').trim_end_matches(']');
    address.parse::<IpAddr>().is_ok()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == computer.to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_names_are_known() {
        for host in [
            "127.0.0.1",
            "192.168.1.5",
            "[::1]",
            "localhost",
            "bumblebee.local",
            "Desk",
            "a.localhost",
        ] {
            assert!(is_local_name(host, "desk"), "{host}");
        }
        for host in [
            "evil.example",
            "local",
            "desk.evil.example",
            "",
            "1.2.3.4.evil.example",
        ] {
            assert!(!is_local_name(host, "desk"), "{host}");
        }
    }

    #[test]
    fn the_session_for_this_folder_comes_first() {
        let mut headers = HeaderMap::new();
        let cookies = "a=1; bumblebee_session_x=other; bumblebee_session_new=2; bumblebee_session_old=1; \
             bumblebee_secure_session_new=3";
        headers.insert(header::COOKIE, cookies.parse().unwrap());
        let first = [
            "bumblebee_session_old".into(),
            "bumblebee_session_new".into(),
        ];
        assert_eq!(sessions_of(&headers, &first, false), ["1", "2", "other"]);
        // Browsers do not let a page on http replace a cookie that was set over https.
        assert_eq!(sessions_of(&headers, &first, true), ["3"]);
    }

    #[test]
    fn wrong_tries_are_limited_per_address_and_in_total() {
        let attempts = Attempts::new(2, 3);
        let ip = |text: &str| text.parse::<IpAddr>().unwrap();
        let wrong = |from: &str| attempts.limit(ip(from), || None::<()>);
        let right = |from: &str| attempts.limit(ip(from), || Some(()));
        assert_eq!(wrong("10.0.0.1"), Ok(None));
        assert_eq!(right("10.0.0.1"), Ok(Some(())));
        assert_eq!(wrong("::ffff:10.0.0.1"), Ok(None));
        assert_eq!(right("10.0.0.1"), Err(60));
        assert_eq!(wrong("2001:db8::1"), Ok(None));
        assert_eq!(right("10.0.0.3"), Err(60), "the total is used up");
    }
}
