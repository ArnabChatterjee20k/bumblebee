import { within } from "./within";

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
/** For the browser to answer one question. */
const ANSWER_TIME = 1000;
const tries: Try[] = [];

/** Follows a new connection until it is open or closed. Returns a function that adds an event. */
export function logTry(title: string, rtc: RTCPeerConnection): (event: string) => void {
  const began = new Date();
  const attempt: Try = { title, rtc, began, wasOpen: false, events: [], pairs: new Map() };
  tries.push(attempt);
  if (tries.length > MAX_TRIES) tries.shift();
  const note = (event: string) => {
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

/** Whether there is anything to tell about a transfer that failed. */
export const hasFailedTry = () =>
  tries.some(({ rtc, wasOpen }) => !wasOpen && rtc.connectionState === "closed");

/** One question that the browser refuses or never answers must not leave the details empty. */
const orElse = <T>(other: T, ask: () => Promise<T>): Promise<T> =>
  within(ANSWER_TIME, Promise.resolve().then(ask)).catch(() => other);

export async function describeTries(): Promise<string> {
  await Promise.all(tries.map(look));
  return [await describeBrowser(), ...tries.map(describeTry)].join("\n\n");
}

const look = (attempt: Try) => orElse(undefined, () => readPairs(attempt));

async function readPairs({ rtc, pairs }: Try): Promise<void> {
  if (rtc.connectionState === "closed") return;
  const stats = new Map<string, RTCStats>(await rtc.getStats());
  for (const entry of stats.values()) {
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

function describeTry({ title, rtc, began, events, pairs }: Try, i: number): string {
  const [here, there] = [rtc.localDescription, rtc.remoteDescription].map(addressesIn);
  const best = [...pairs.values()].sort(
    (a, b) => b.answered - a.answered || b.received - a.received || b.sent - a.sent,
  );
  return [
    `${i + 1}. ${title}, ${clock(began)}`,
    events.join(", "),
    `Here: ${here?.map(kindOfAddress).join(", ") || "no address"}`,
    `There: ${there?.map((address) => withNetwork(address, here ?? [])).join(", ") || "no address"}`,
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
  if (address.includes(":")) {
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
  here.some((own) => networkOf(own) === networkOf(address) && !address.endsWith(".local"))
    ? `${kindOfAddress(address)} (same network as here)`
    : kindOfAddress(address);

/** The part that devices on one network usually share. */
const networkOf = (address: string) =>
  address.includes(":")
    ? address.split(":").slice(0, 4).join(":")
    : address.split(".").slice(0, 3).join(".");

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

interface AgentData {
  getHighEntropyValues(names: string[]): Promise<{
    platform?: string;
    platformVersion?: string;
    model?: string;
    fullVersionList?: { brand: string; version: string }[];
  }>;
}

async function browserVersion(): Promise<string> {
  const { userAgentData } = navigator as { userAgentData?: AgentData };
  if (!userAgentData) return navigator.userAgent;
  const { platform, platformVersion, model, fullVersionList } =
    await userAgentData.getHighEntropyValues(["platformVersion", "model", "fullVersionList"]);
  const brands = (fullVersionList ?? []).filter(({ brand }) => !/not.?a.?brand/i.test(brand));
  return [
    ...brands.map(({ brand, version }) => `${brand} ${version}`),
    `${platform} ${platformVersion}`,
    ...(model ? [model] : []),
  ].join(", ");
}

const clock = (time: Date) => time.toTimeString().slice(0, 8);
