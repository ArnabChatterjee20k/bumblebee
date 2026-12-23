const KEY = "bumblebee.name";

// Two phones of the same kind would otherwise look the same in a list.
const FLOWERS = [
  "Aster",
  "Clover",
  "Cosmos",
  "Crocus",
  "Dahlia",
  "Daisy",
  "Heather",
  "Iris",
  "Lavender",
  "Lilac",
  "Lotus",
  "Mallow",
  "Marigold",
  "Peony",
  "Poppy",
  "Primrose",
  "Sage",
  "Tulip",
  "Violet",
  "Zinnia",
];

function kindOfDevice(userAgent: string): string {
  if (/Android/.test(userAgent))
    return /Mobile/.test(userAgent) ? "Android phone" : "Android tablet";
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/Windows/.test(userAgent)) return "Windows PC";
  if (/Macintosh/.test(userAgent)) return "Mac";
  if (/Linux|CrOS/.test(userAgent)) return "Linux PC";
  return "Device";
}

/** What people call this device, as in "this phone". */
function commonName(userAgent: string): string {
  const kind = kindOfDevice(userAgent);
  if (kind.endsWith("phone")) return "phone";
  if (kind.endsWith("tablet")) return "tablet";
  return kind === "Device" ? "device" : "computer";
}

/** Where people find what the browser downloaded. */
export function downloadsPlace(
  userAgent = navigator.userAgent,
  touchPoints = navigator.maxTouchPoints,
): string {
  // An iPad says that it is a Mac, but no Mac has a touch screen.
  const isIpad = /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
  if (isIpad || /iPhone/.test(userAgent)) return "Downloads in the Files app";
  return `this ${commonName(userAgent)}’s Downloads`;
}

export function guessName(userAgent = navigator.userAgent, random = Math.random()): string {
  return `${kindOfDevice(userAgent)} (${FLOWERS[Math.floor(random * FLOWERS.length)]})`;
}

const MADE_UP = new RegExp(`^(.+) \\((${FLOWERS.join("|")})\\)$`);

/** Another flower when a made-up name is taken. Names that people typed stay as they are. */
export function freeName(name: string, taken: string[], random = Math.random()): string {
  const [, kind] = MADE_UP.exec(name) ?? [];
  if (!kind || !taken.includes(name)) return name;
  const free = FLOWERS.map((flower) => `${kind} (${flower})`).filter((it) => !taken.includes(it));
  return free[Math.floor(random * free.length)] ?? name;
}

/** As many characters as the computer keeps. */
export const MAX_NAME = 40;

/** A name from a link. Whole characters, because half of one can't be sent. */
export const cleanName = (name: string): string =>
  [...name.replace(/\p{Cc}/gu, "").trim()].slice(0, MAX_NAME).join("");

/** The page is open on the computer that runs bumblebee. */
export const onComputer = () => /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(location.hostname);

/** The name chosen earlier, or a guess that is then kept. */
export function loadName(computer?: string): string {
  const guess = computer && onComputer() ? `Browser on ${computer}` : guessName();
  const name = localStorage.getItem(KEY) ?? guess;
  saveName(name);
  return name;
}

export function saveName(name: string): void {
  localStorage.setItem(KEY, name);
}
