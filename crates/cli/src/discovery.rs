//! Finding other bumblebee servers on the network, and being found, with mDNS.

use std::collections::BTreeMap;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bumblebee_core::secret;
use mdns_sd::{ResolvedService, ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::Serialize;

use crate::network;

const SERVICE: &str = "_bumblebee._tcp.local.";
/// Another computer that already has this name makes mdns-sd pick `bumblebee-2.local`, and so on.
const HOST: &str = "bumblebee.local.";
/// A DNS label holds 63 bytes; this leaves room for a " (2)".
const MAX_NAME: usize = 58;

#[derive(Debug, Clone, Serialize)]
pub struct Nearby {
    pub name: String,
    pub url: String,
}

pub struct Discovery {
    daemon: ServiceDaemon,
    nearby: Arc<Mutex<BTreeMap<String, Nearby>>>,
}

impl Discovery {
    pub fn start(name: &str, port: u16, tls: bool) -> mdns_sd::Result<Self> {
        let daemon = ServiceDaemon::new()?;
        let id = secret::id();
        let scheme = if tls { "https" } else { "http" };
        let properties = [("id", id.as_str()), ("scheme", scheme)];
        let instance: String = name
            .char_indices()
            .take_while(|(at, c)| at + c.len_utf8() <= MAX_NAME)
            .map(|(_, c)| c)
            .collect();
        let service = ServiceInfo::new(SERVICE, &instance, HOST, "", port, &properties[..])?
            .enable_addr_auto();
        daemon.register(service)?;

        let events = daemon.browse(SERVICE)?;
        let nearby = Arc::new(Mutex::new(BTreeMap::new()));
        let found = nearby.clone();
        // Ends when the daemon shuts down.
        std::thread::spawn(move || {
            for event in events.iter() {
                let mut found = found.lock().unwrap_or_else(PoisonError::into_inner);
                match event {
                    ServiceEvent::ServiceResolved(service)
                        if service.get_property_val_str("id") != Some(id.as_str()) =>
                    {
                        if let Some(other) = describe(&service) {
                            found.insert(service.get_fullname().to_string(), other);
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, name) => {
                        found.remove(&name);
                    }
                    _ => {}
                }
            }
        });
        Ok(Self { daemon, nearby })
    }

    pub fn nearby(&self) -> Vec<Nearby> {
        let nearby = self.nearby.lock().unwrap_or_else(PoisonError::into_inner);
        nearby.values().cloned().collect()
    }

    /// Tells the network we are leaving.
    pub fn stop(&self) {
        if let Ok(done) = self.daemon.shutdown() {
            let _ = done.recv_timeout(Duration::from_millis(500));
        }
    }
}

fn describe(service: &ResolvedService) -> Option<Nearby> {
    let ours = network::local_addresses();
    let same_network = |a: &Ipv4Addr| ours.iter().any(|b| a.octets()[..3] == b.octets()[..3]);
    let mut addresses: Vec<Ipv4Addr> = service.get_addresses_v4().into_iter().collect();
    addresses.sort_by_key(|a| (!same_network(a), !a.is_private(), *a));
    let address = addresses.first()?;
    let scheme = match service.get_property_val_str("scheme") {
        Some("https") => "https",
        _ => "http",
    };
    let name = mdns_sd::instance_name_unescaped(service.get_fullname());
    Some(Nearby {
        name: bumblebee_core::clean_device_name(&name),
        url: format!("{scheme}://{address}:{}/", service.get_port()),
    })
}
