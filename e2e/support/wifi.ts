import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Everything here carries this name and the process id of the test run, and nothing else is touched. */
export const PREFIX = "bumblebee-wifi";
const SUBNET = "192.168.77";
/** The name of the network card inside each device. */
const CARD = "wlan0";

export const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const listed = () =>
  run("ip", "netns", "list")
    .split("\n")
    .map((line) => line.split(" ")[0] ?? "")
    .filter((name) => name.startsWith(`${PREFIX}-`));

/** Why this computer can't pretend to be a Wi-Fi, or null when it can. */
export function whyNoWifi(): string | null {
  if (process.platform !== "linux") return "it needs Linux";
  if (process.getuid?.() !== 0) return "it needs root; AGENTS.md has the command";
  const name = `${PREFIX}-${process.pid}-try`;
  try {
    run("ip", "netns", "add", name);
    try {
      run("ip", "-n", name, "link", "add", "br0", "type", "bridge");
      run("ip", "-n", name, "link", "add", "wlan0", "type", "veth", "peer", "name", "port1");
      run("tc", "-n", name, "qdisc", "add", "dev", "wlan0", "root", ...slow(100));
      run("nsenter", `--net=/run/netns/${name}`, "true");
    } finally {
      remove(name);
    }
  } catch (error) {
    return `this computer can't make separate networks: ${(error as Error).message}`;
  }
  return null;
}

/** Removes what runs that were killed have left behind. A run that is still going keeps its own. */
export function removeAbandoned(): void {
  for (const name of listed()) {
    const owner = Number(name.slice(PREFIX.length + 1).split("-")[0]);
    try {
      process.kill(owner, 0);
    } catch {
      remove(name);
    }
  }
}

export function remove(name: string): void {
  // A network lives on for as long as a program runs in it.
  for (const pid of run("ip", "netns", "pids", name).split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {} // It has just ended by itself.
  }
  run("ip", "netns", "del", name);
}

/** The `tc` words for a link of this speed. */
function slow(megabits: number): string[] {
  // Enough for what passes between two ticks of the kernel's clock, or the link would be slower.
  const burst = Math.max(64, Math.ceil(megabits * 0.6));
  return ["tbf", "rate", `${megabits}mbit`, "burst", `${burst}kb`, "latency", "50ms"];
}

/**
 * A Wi-Fi made of network namespaces: one for the router and one per device. Each device has its own
 * address and a link of limited speed. The router is a namespace too, so the rules that Docker or a
 * firewall put on this computer don't apply, and removing the namespaces removes everything.
 */
export class Wifi {
  private readonly devices = new Map<string, WifiDevice>();
  private readonly name: string;

  constructor(
    /** Of each device, in each direction. */
    readonly megabits: number,
    /** Guest Wi-Fi: phones reach the computer but not each other. */
    private readonly keepsPhonesApart: boolean,
    /** Where the start scripts go. */
    private readonly folder: string,
  ) {
    this.name = `${PREFIX}-${process.pid}`;
    run("ip", "netns", "add", this.router);
    this.inRouter("link", "add", "br0", "type", "bridge");
    this.inRouter("addr", "add", `${SUBNET}.1/24`, "dev", "br0");
    this.inRouter("link", "set", "br0", "up");
  }

  /** The device of this name, which joins the Wi-Fi the first time. */
  device(name: string, kind: "phone" | "computer"): WifiDevice {
    const known = this.devices.get(name);
    if (known) return known;
    const number = this.devices.size + 1;
    const [network, port] = [`${this.name}-${number}`, `port${number}`];
    run("ip", "netns", "add", network);
    this.inRouter("link", "add", port, "type", "veth", "peer", "name", CARD, "netns", network);
    this.inRouter("link", "set", port, "master", "br0", "up");
    if (this.keepsPhonesApart && kind === "phone") {
      run("bridge", "-n", this.router, "link", "set", "dev", port, "isolated", "on");
    }
    limit(this.router, port, this.megabits);
    limit(network, CARD, this.megabits);
    const device = new WifiDevice(network, `${SUBNET}.${100 + number}`, this.folder);
    this.devices.set(name, device);
    return device;
  }

  remove(): void {
    for (const name of listed()) {
      if (name.startsWith(`${this.name}-`)) remove(name);
    }
  }

  private get router(): string {
    return `${this.name}-router`;
  }

  private inRouter(...args: string[]): void {
    run("ip", "-n", this.router, ...args);
  }
}

function limit(network: string, card: string, megabits: number): void {
  const add = ["-n", network, "qdisc", "add", "dev", card];
  run("tc", ...add, "root", "handle", "1:", ...slow(megabits));
  try {
    // The time a packet spends in the air. Not every kernel can do this.
    run("tc", ...add, "parent", "1:1", "handle", "10:", "netem", "delay", "2ms", "limit", "10000");
  } catch {}
}

/** One device as the network sees it. */
export class WifiDevice {
  constructor(
    private readonly network: string,
    readonly address: string,
    private readonly folder: string,
  ) {
    this.ip("link", "set", "lo", "up");
    this.connect();
  }

  /** As in the middle of a transfer out of the house: the card is off and the address is gone. */
  disconnect(): void {
    this.ip("link", "set", CARD, "down");
    this.ip("addr", "flush", "dev", CARD);
  }

  /** As Android does when the Wi-Fi is gone. Left alone, a connection survives a short loss. */
  endConnections(): void {
    run("ip", "netns", "exec", this.network, "ss", "-K", "-tn");
  }

  connect(): void {
    this.ip("addr", "add", `${this.address}/24`, "dev", CARD);
    this.ip("link", "set", CARD, "up");
    this.ip("route", "add", "default", "via", `${SUBNET}.1`);
  }

  /** Bytes that have really passed its network card, headers and repeats included. */
  traffic(): { sent: number; received: number } {
    const [card] = JSON.parse(run("ip", "-n", this.network, "-j", "-s", "link", "show", CARD));
    return { sent: card.stats64.tx.bytes, received: card.stats64.rx.bytes };
  }

  startScript(program: string): string {
    return startScript(this.network, program, this.folder);
  }

  private ip(...args: string[]): void {
    run("ip", "-n", this.network, ...args);
  }
}

/** A script that starts `program` in this network. It stays the same process, so it can be stopped. */
export function startScript(network: string, program: string, folder: string): string {
  const script = join(folder, `${network}-${program.replace(/\W+/g, "-")}.sh`);
  writeFileSync(
    script,
    `#!/bin/sh\nexec nsenter --net=/run/netns/${network} ${quote(program)} "$@"\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
