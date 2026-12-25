import { PREFIX, remove, run, startScript } from "./wifi";

/** Addresses that only exist in here. The first one looks like a server on the internet. */
export const INTERNET = "185.199.108.153";
const PROVIDER = "100.70.1.1";
const MOBILE = "100.70.1.23";
const HOTSPOT = "192.168.43.1";
const GUEST = "192.168.43.57";
const NEW_GUEST = "192.168.43.58";

/**
 * Two phones without a Wi-Fi: one has mobile data and makes a hotspot, the other one is its guest.
 * Names ending in .local, behind which browsers hide addresses, can't be looked up.
 */
export class Hotspot {
  private readonly name = `${PREFIX}-${process.pid}`;
  private readonly internet = `${this.name}-internet`;
  private readonly networks = { host: `${this.name}-host`, guest: `${this.name}-guest` };

  constructor(private readonly folder: string) {
    const { internet } = this;
    const { host, guest } = this.networks;
    for (const network of [internet, host, guest]) {
      run("ip", "netns", "add", network);
      run("ip", "-n", network, "link", "set", "lo", "up");
    }
    run("ip", "-n", host, "link", "add", "mobile0", "type", "veth", ...peer("up0", internet));
    run("ip", "-n", host, "link", "add", "ap0", "type", "veth", ...peer("wlan0", guest));
    use(internet, "lo", `${INTERNET}/32`);
    use(internet, "up0", `${PROVIDER}/24`);
    use(host, "ap0", `${HOTSPOT}/24`);
    use(guest, "wlan0", `${GUEST}/24`);
    run("ip", "-n", guest, "route", "add", "default", "via", HOTSPOT);
    this.turnMobileDataOn();
    run("ip", "netns", "exec", host, "sysctl", "-qw", "net.ipv4.ip_forward=1");
    const nft = (network: string, rules: string) =>
      run("ip", "netns", "exec", network, "nft", rules);
    nft(host, "add table ip nat");
    nft(host, "add chain ip nat out { type nat hook postrouting priority 100; }");
    nft(host, "add rule ip nat out oifname mobile0 masquerade");
    for (const network of [host, guest]) {
      nft(network, "add table inet names");
      nft(network, "add chain inet names out { type filter hook output priority 0; }");
      nft(network, "add rule inet names out udp dport 5353 drop");
    }
  }

  turnMobileDataOff(): void {
    run("ip", "-n", this.networks.host, "addr", "flush", "dev", "mobile0");
    run("ip", "-n", this.networks.host, "link", "set", "mobile0", "down");
  }

  /** As when Android keeps the browser of one phone from the other: only pages still load. */
  separate(): void {
    const { host } = this.networks;
    const nft = (rules: string) => run("ip", "netns", "exec", host, "nft", rules);
    nft("add chain inet names in { type filter hook input priority 0; }");
    nft("add rule inet names in iifname ap0 meta l4proto udp drop");
    nft("add rule inet names out oifname ap0 meta l4proto udp drop");
  }

  /** As when it was off for a moment. */
  giveGuestNewAddress(): void {
    const { guest } = this.networks;
    run("ip", "-n", guest, "addr", "flush", "dev", "wlan0");
    use(guest, "wlan0", `${NEW_GUEST}/24`);
    run("ip", "-n", guest, "route", "add", "default", "via", HOTSPOT);
  }

  /** A script that starts `program` on one of the phones, or on a server on the internet. */
  startScript(where: "host" | "guest" | "internet", program: string): string {
    const network = where === "internet" ? this.internet : this.networks[where];
    return startScript(network, program, this.folder);
  }

  remove(): void {
    for (const network of [this.internet, ...Object.values(this.networks)]) remove(network);
  }

  private turnMobileDataOn(): void {
    const { host } = this.networks;
    use(host, "mobile0", `${MOBILE}/24`);
    run("ip", "-n", host, "route", "add", "default", "via", PROVIDER);
  }
}

const peer = (card: string, network: string) => ["peer", "name", card, "netns", network];

function use(network: string, card: string, address: string): void {
  run("ip", "-n", network, "addr", "add", address, "dev", card);
  run("ip", "-n", network, "link", "set", card, "up");
}
