//! What people read in the terminal, attached to one and not.

use crate::support::Server;

#[test]
fn introduce_shows_addresses_that_can_be_opened() {
    let shown = Server::run(&["introduce"]).output.join("\n");
    assert!(!shown.contains("0.0.0.0"), "{shown}");
    assert!(shown.contains("http://127.0.0.1:"), "{shown}");
    for address in bumblebee_server::network::local_addresses() {
        assert!(shown.contains(&format!("http://{address}:")), "{shown}");
    }
    assert!(shown.contains("public address with https"), "{shown}");
    let shown = Server::run(&["introduce", "--bind", "127.0.0.1"])
        .output
        .join("\n");
    assert!(!shown.contains("On another device"), "{shown}");
}
