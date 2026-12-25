import { within } from "./within";

/** For the browser to answer one question. */
const ANSWER_TIME = 1000;
/** Android's permission for nearby devices is only needed since then. */
const FIRST_ANDROID = 17;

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

/** What can keep this page from other devices. */
export interface Blocks {
  /** Android may do it on one of the two, and no page can see that. */
  byAndroid: boolean;
  /** The person, or the browser by itself, said no for this site. */
  bySite: boolean;
}

export async function findBlocks(): Promise<Blocks> {
  const [version, state] = await Promise.all([
    orElse(null, androidVersion),
    orElse(null, async () => {
      const name = "local-network-access" as PermissionName;
      return (await navigator.permissions.query({ name })).state;
    }),
  ]);
  return {
    byAndroid: version === null || version >= FIRST_ANDROID,
    // On plain http it says "denied" without meaning it.
    bySite: isSecureContext && state === "denied",
  };
}

/** Null when unknown, and on other devices: then the other one may have a newer Android. */
async function androidVersion(): Promise<number | null> {
  const agent = agentData();
  if (agent?.platform !== "Android") return null;
  const { platformVersion } = await agent.getHighEntropyValues(["platformVersion"]);
  return Number.parseInt(platformVersion ?? "", 10) || null;
}
