import { within } from "./within";

/** For the browser to answer one question. */
const ANSWER_TIME = 1000;
/** Android's permission for nearby devices is only needed since then. */
const FIRST_ANDROID = 17;
/** Since then macOS lets an app send to local devices only with a permission. */
const FIRST_MACOS = 15;

/** With another answer when the browser refuses the question or never answers it. */
export const orElse = <T>(other: T, ask: () => Promise<T>): Promise<T> =>
  within(ANSWER_TIME, Promise.resolve().then(ask)).catch(() => other);

export interface AgentData {
  brands: { brand: string }[];
  platform: string;
  getHighEntropyValues(names: string[]): Promise<{
    platform?: string;
    platformVersion?: string;
    model?: string;
    fullVersionList?: { brand: string; version: string }[];
  }>;
}

/** Null on plain http and in some browsers. */
export const agentData = () => (navigator as { userAgentData?: AgentData }).userAgentData ?? null;

/** What a person can check when two devices heard nothing of each other. */
export interface Checks {
  /** Where to look at Android's permission. Null when no such phone takes part. */
  android: Phones | null;
  /** Where to look at the permission of macOS. Null when no such Mac is known to take part. */
  mac: Macs | null;
  /** The person, or the browser by itself, said no for this site. */
  isSiteBlocked: boolean;
}

/** `none`: nobody knows whether one of them is an Android phone. */
export type Phones = "both" | "this" | "other" | "none";

export type Macs = "both" | "this" | "other";

/** `other`: the name of the other device, if it is known. */
export async function findChecks(other: string | null): Promise<Checks> {
  const [version, macVersion, state] = await Promise.all([
    orElse(null, () => versionOn("Android")),
    orElse(null, () => versionOn("macOS")),
    orElse(null, async () => {
      const name = "local-network-access" as PermissionName;
      return (await navigator.permissions.query({ name })).state;
    }),
  ]);
  return {
    android: version !== null && version < FIRST_ANDROID ? null : phonesToCheck(other),
    mac: macsToCheck(other, macVersion),
    // On plain http it says "denied" without meaning it.
    isSiteBlocked: isSecureContext && state === "denied",
  };
}

function phonesToCheck(other: string | null): Phones | null {
  const isOtherAndroid = other !== null && /android/i.test(other);
  const isKnownNot = other !== null && /^(iPhone|Windows PC|Mac|Linux PC)\b/.test(other);
  if (isAndroid()) return isKnownNot ? "this" : "both";
  if (isOtherAndroid) return "other";
  return isKnownNot ? null : "none";
}

function macsToCheck(other: string | null, version: number | null): Macs | null {
  const isHere = isMac() && (version === null || version >= FIRST_MACOS);
  const isThere = other !== null && /^Mac\b/.test(other);
  if (isHere) return isThere ? "both" : "this";
  return isThere ? "other" : null;
}

/** Not Safari, which needs no permission, and not an iPad, which says that it is a Mac. */
const isMac = () =>
  /Macintosh/.test(navigator.userAgent) &&
  /Chrome|Firefox/.test(navigator.userAgent) &&
  !(navigator.maxTouchPoints > 1);

const isAndroid = () => /Android/.test(navigator.userAgent);

/** Null when unknown, and on other devices. */
async function versionOn(system: string): Promise<number | null> {
  const agent = agentData();
  if (agent?.platform !== system) return null;
  const { platformVersion } = await agent.getHighEntropyValues(["platformVersion"]);
  return Number.parseInt(platformVersion ?? "", 10) || null;
}
