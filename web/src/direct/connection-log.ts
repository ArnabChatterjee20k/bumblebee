import { agentData, orElse } from "./blocked";

/**
 * How the last tries to connect went, for a person to pass on when none worked. Kept in this page
 * only. Never holds a whole address, nor anything else that a code contains.
 */
interface Try {
  title: string;
  rtc: RTCPeerConnection;
  began: Date;
  wasOpen: boolean;
  events: string[];
  /** Addresses, as far as told. Firefox forgets them when the connection closes. */
  here: string[];
  there: string[] | null;
  /** Those of this device that belong to mobile data or a VPN, as far as the browser tells. */
  farAway: Set<string>;
  /** What the browser did with each pair of addresses. It forgets those that failed. */
  pairs: Map<string, Pair>;
}

interface Pair {
  text: string;
  /** Asked by this device, answered to it, and asked by the other device. */
  sent: number;
  answered: number;
  received: number;
}

const MAX_TRIES = 4;
const MAX_EVENTS = 12;
const MAX_PAIRS = 8;
const LOOK_EVERY = 1000;
const tries: Try[] = [];

/** Follows a new connection until it is open or closed. Returns a function that adds an event. */
export function logTry(title: string, rtc: RTCPeerConnection): (event: string) => void {
  const began = new Date();
  const attempt: Try = {
    title,
    rtc,
    began,
    wasOpen: false,
    events: [],
    here: [],
    there: null,
    farAway: new Set(),
    pairs: new Map(),
  };
  tries.push(attempt);
  if (tries.length > MAX_TRIES) tries.shift();
  const note = (event: string) => {
    readAddresses(attempt);
    const seconds = ((Date.now() - began.getTime()) / 1000).toFixed(1);
    if (attempt.events.length < MAX_EVENTS) attempt.events.push(`${seconds} s ${event}`);
  };
  rtc.addEventListener("connectionstatechange", () => {
    note(rtc.connectionState);
    if (rtc.connectionState === "connected") attempt.wasOpen = true;
    void look(attempt);
  });
  const timer = setInterval(() => {
    if (["connected", "closed"].includes(rtc.connectionState)) clearInterval(timer);
    else void look(attempt);
  }, LOOK_EVERY);
  return note;
}

/** The last try knew where the other device is, asked it, and heard nothing at all. */
export function wasUnanswered(): boolean {
  const last = tries.at(-1);
  if (!last || last.wasOpen || !last.there) return false;
  return [...last.pairs.values()].every(({ answered, received }) => answered + received === 0);
}

/**
 * Both told an address like those of a Wi-Fi in the last try, and none fit together. That is no
 * proof: a phone may not know the address of its own hotspot.
 */
export function seemApart(): boolean {
  const last = tries.at(-1);
  const here =
    last?.here.filter((address) => isOfWifi(address) && !last.farAway.has(address)) ?? [];
  const there = last?.there?.filter(isOfWifi) ?? [];
  const doFit = here.some((own) => there.some((other) => shareNetwork(own, other)));
  return here.length > 0 && there.length > 0 && !doFit;
}

const isOfWifi = (address: string) =>
  !isIpv6(address) && kindOfAddress(address).startsWith("private");

export async function describeTries(): Promise<string> {
  await Promise.all(tries.map(look));
  return [await describeBrowser(), ...tries.map(describeTry)].join("\n\n");
}

const look = (attempt: Try) => orElse(undefined, () => readPairs(attempt));

function readAddresses(attempt: Try): void {
  const { rtc } = attempt;
  if (rtc.connectionState === "closed") return;
  attempt.here = addressesIn(rtc.localDescription);
  attempt.there = rtc.remoteDescription && addressesIn(rtc.remoteDescription);
}

async function readPairs(attempt: Try): Promise<void> {
  const { rtc, pairs } = attempt;
  if (rtc.connectionState === "closed") return;
  readAddresses(attempt);
  const stats = new Map<string, RTCStats>(await rtc.getStats());
  for (const entry of stats.values()) {
    if (entry.type === "local-candidate") {
      const { address, networkType = "" } = entry as CandidateStats;
      if (address && ["cellular", "vpn"].includes(networkType)) attempt.farAway.add(address);
    }
    if (entry.type !== "candidate-pair") continue;
    const pair = entry as RTCIceCandidatePairStats;
    const [here, there] = [pair.localCandidateId, pair.remoteCandidateId].map((id) =>
      kindOfCandidate(stats.get(id) as CandidateStats | undefined),
    );
    const { requestsSent = 0, responsesReceived = 0, requestsReceived = 0 } = pair;
    pairs.set(pair.id, {
      text: `${here} → ${there}: ${pair.state}${pair.nominated ? ", in use" : ""}`,
      sent: requestsSent,
      answered: responsesReceived,
      received: requestsReceived,
    });
  }
}

type CandidateStats = RTCStats & {
  address?: string | null;
  candidateType?: string;
  /** Only in Chrome. */
  networkType?: string;
};

function kindOfCandidate(candidate: CandidateStats | undefined): string {
  if (!candidate) return "unknown";
  const { address, candidateType, networkType } = candidate;
  const found = candidateType === "prflx" ? "found on the way" : "hidden";
  const kind = address ? kindOfAddress(address) : found;
  return networkType && networkType !== "unknown" ? `${kind} (${networkType})` : kind;
}

function describeTry({ title, began, events, here, there, pairs }: Try, i: number): string {
  const best = [...pairs.values()].sort(
    (a, b) => b.answered - a.answered || b.received - a.received || b.sent - a.sent,
  );
  return [
    `${i + 1}. ${title}, ${clock(began)}`,
    events.join(", "),
    `Here: ${here.map(kindOfAddress).join(", ") || "no address"}`,
    `There: ${there?.map((address) => withNetwork(address, here)).join(", ") || "no address"}`,
    ...best
      .slice(0, MAX_PAIRS)
      .map(
        ({ text, sent, answered, received }) =>
          `${text}, asked ${sent}, answered ${answered}, was asked ${received}`,
      ),
    ...(best.length > MAX_PAIRS ? [`and ${best.length - MAX_PAIRS} more`] : []),
  ].join("\n");
}

const addressesIn = (description: RTCSessionDescription | null): string[] => [
  ...new Set(
    [...(description?.sdp ?? "").matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) \d+ typ host/gim)].map(
      ([, address = ""]) => address,
    ),
  ),
];

/** Says enough to tell the causes apart, and not where the device is. */
export function kindOfAddress(address: string): string {
  if (address.endsWith(".local")) return "hidden";
  if (isIpv6(address)) {
    if (/^f[cd]/i.test(address)) return "private v6";
    return /^fe[89ab]/i.test(address) ? "link-local v6" : "public v6";
  }
  const [a = 0, b = 0, c] = address.split(".").map(Number);
  if (a === 10) return "private 10.…";
  if (a === 192 && b === 168) return "private 192.168.…";
  if (a === 172 && b >= 16 && b < 32) return "private 172.…";
  if (a === 100 && b >= 64 && b < 128) return "mobile 100.…";
  if (a === 192 && b === 0 && c === 0) return "mobile 192.0.0.…";
  if (a === 169 && b === 254) return "link-local";
  return "public v4";
}

const withNetwork = (address: string, here: string[]) =>
  here.some((own) => shareNetwork(own, address) && !address.endsWith(".local"))
    ? `${kindOfAddress(address)} (same network as here)`
    : kindOfAddress(address);

const isIpv6 = (address: string) => address.includes(":");

const shareNetwork = (a: string, b: string) => networkOf(a) === networkOf(b);

/** The part that devices on one network usually share. Some homes use the last ten bits. */
function networkOf(address: string): string {
  if (isIpv6(address)) return address.split(":").slice(0, 4).join(":");
  const [a, b, c] = address.split(".").map(Number);
  return [a, b, (c ?? 0) >> 2].join(".");
}

async function describeBrowser(): Promise<string> {
  const { connection } = navigator as { connection?: { type?: string } };
  const permissions = await Promise.all(
    ["camera", "local-network-access"].map(async (name) => {
      const status = await orElse(null, () =>
        navigator.permissions.query({ name: name as PermissionName }),
      );
      return status ? `${name} ${status.state}` : [];
    }),
  );
  return [
    `${new Date().toISOString().slice(0, 10)}, opened ${clock(new Date(performance.timeOrigin))}, now ${clock(new Date())}`,
    `Page ${import.meta.url.split("/").pop()}`,
    await orElse(navigator.userAgent, browserVersion),
    `Internet: ${connection?.type ?? (navigator.onLine ? "yes" : "no")}`,
    permissions.flat().join(", ") || "Permissions: unknown",
  ].join("\n");
}

async function browserVersion(): Promise<string> {
  const agent = agentData();
  if (!agent) return navigator.userAgent;
  const { platform, platformVersion, model, fullVersionList } = await agent.getHighEntropyValues([
    "platformVersion",
    "model",
    "fullVersionList",
  ]);
  const brands = (fullVersionList ?? []).filter(({ brand }) => !/not.?a.?brand/i.test(brand));
  return [
    ...brands.map(({ brand, version }) => `${brand} ${version}`),
    `${platform} ${platformVersion}`,
    ...(model ? [model] : []),
  ].join(", ");
}

const clock = (time: Date) => time.toTimeString().slice(0, 8);
