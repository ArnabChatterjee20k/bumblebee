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

// An iPad says that it is a Mac, but no Mac has a touch screen.
const isIpad = (userAgent: string, touchPoints: number) =>
  /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);

/** A phone or a tablet. They turn the screen off, and stop pages that are out of sight. */
export const isHandheld = (
  userAgent = navigator.userAgent,
  touchPoints = navigator.maxTouchPoints,
): boolean => /Android|iPhone/.test(userAgent) || isIpad(userAgent, touchPoints);

/** Where people find what the browser downloaded. */
export function downloadsPlace(
  userAgent = navigator.userAgent,
  touchPoints = navigator.maxTouchPoints,
): string {
  if (isIpad(userAgent, touchPoints) || /iPhone/.test(userAgent))
    return "Downloads in the Files app";
  return `this ${commonName(userAgent)}’s Downloads`;
}

const MEDIA =
  /\.(jpe?g|png|gif|webp|avif|heic|mp4|m4v|mov|webm|mkv|3gp|mp3|m4a|aac|ogg|opus|wav|flac)$/i;

const asksAboutNames = (userAgent = navigator.userAgent): boolean =>
  /Android/.test(userAgent) && /Chrome\//.test(userAgent);

/**
 * What to choose when the browser asks about files with these names, or null when it won't ask.
 * Over http, Chrome and its relatives hold many downloads back. On Android they also ask when the
 * name is there already, and once more about apps. The page sees neither question nor answer.
 */
function rightAnswers(names: string[], userAgent: string, isSecure: boolean): string[] {
  const isHeldBack =
    !isSecure && /Chrome\//.test(userAgent) && names.some((name) => !MEDIA.test(name));
  if (asksAboutNames(userAgent)) {
    return isHeldBack ? ["“Keep”", "“Download”", "“Download anyway”"] : ["“Download”"];
  }
  return isHeldBack ? ["“Keep”"] : [];
}

const either = (answers: string[]): string | null =>
  answers.join(", ").replace(/, ([^,]+)$/, " or $1") || null;

export const rightAnswer = (
  names: string[],
  userAgent = navigator.userAgent,
  isSecure = globalThis.isSecureContext,
): string | null => either(rightAnswers(names, userAgent, isSecure));

/** What was handed to the browser's downloads: one file, or a zip of several. */
interface Downloaded {
  label: string;
  files: number;
}

const zipName = ({ label }: Downloaded) => `${label.replace(/[/\\]/g, "_")}.zip`;
// The one file in a folder has the name of the folder here.
const called = (download: Downloaded) => (download.files === 1 ? "it" : `“${zipName(download)}”`);

const nameOf = (download: Downloaded) =>
  download.files === 1 ? download.label : zipName(download);

/** What to do when the browser asks about the download, or null when it won't. */
export function keepHint(download: Downloaded): string | null {
  const answer = rightAnswer([nameOf(download)]);
  return answer && `If the browser asks about ${called(download)}, choose ${answer}.`;
}

/**
 * The same in short, for a file on its way: the next question has to fit on the screen below it.
 * The question about apps comes last, and by then the card says all of it.
 */
export function shortKeepHint(
  download: Downloaded,
  userAgent = navigator.userAgent,
  isSecure = globalThis.isSecureContext,
): string | null {
  const answer = either(rightAnswers([nameOf(download)], userAgent, isSecure).slice(0, 2));
  return answer && `If the browser asks, choose ${answer}.`;
}

/** For after the download began. The page can't tell whether it ended, or whether it is kept. */
export function afterDownload(download: Downloaded): string {
  const hint = keepHint(download);
  const place = downloadsPlace();
  const renamed = asksAboutNames() ? " There may be a number after its name." : "";
  return hint
    ? `${hint} Then look for it in ${place}.${renamed}`
    : `Look for ${called(download)} in ${place}.`;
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
