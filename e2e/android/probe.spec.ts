// Only an experiment for #442: does Chrome survive that the page takes and drops memory?
import { hashFile, makeFile } from "../support/files";
import { PIN } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

const FIRST = 80 * 1024 * 1024;
const LOW = process.env.LOW ? "--enable-low-end-device-mode" : "";

interface Probe {
  marker: string;
  taken: number;
  refused: number;
  gap: number;
  held?: unknown;
}
const probe = () => (window as unknown as { probe: Probe }).probe;

const rounds = [
  ...[1, 2, 3, 4, 5].map((n) => ({ kind: "quiet", secure: true, n })),
  ...[1, 2, 3].map((n) => ({ kind: "running", secure: true, n })),
  ...[1, 2].map((n) => ({ kind: "held+running", secure: true, n })),
  ...[1, 2].map((n) => ({ kind: "quiet", secure: false, n })),
  ...[1].map((n) => ({ kind: "held+running", secure: false, n })),
];

for (const { kind, secure, n } of rounds) {
  test(`${kind} ${secure ? "secure" : "http"} ${n}`, async ({ bare, server, newDevice, scratch }) => {
    test.setTimeout(720_000);
    const { origin } = new URL(server.address);
    await bare.disconnect();
    await bare.openChrome(
      "Anna’s phone",
      `${LOW} ${secure ? `--unsafely-treat-insecure-origin-as-secure=${origin}` : ""}`,
    );
    const { page } = bare.device;
    let crashed = false;
    page.on("crash", () => {
      crashed = true;
    });
    await page.addInitScript(() => {
      if (parent !== window) return;
      const state = { marker: String(Math.random()), taken: 0, refused: 0, gap: 0 };
      Object.assign(window, { probe: state });
      const { construct } = Reflect;
      Reflect.construct = ((...args: Parameters<typeof construct>) => {
        const isIt = args[0] === ArrayBuffer && args[1][0] === 32_000_000;
        if (isIt) state.taken++;
        try {
          return construct(...args);
        } catch (error) {
          if (isIt) state.refused++;
          throw error;
        }
      }) as typeof construct;
      let last = performance.now();
      setInterval(() => {
        const now = performance.now();
        state.gap = Math.max(state.gap, now - last);
        last = now;
      }, 20);
    });
    await bare.pair(server.address, PIN);
    const laptop = await newDevice("computer", "Ravi’s laptop");
    await laptop.pair(server.address, PIN);
    const first = await makeFile(scratch, "first.mp4", FIRST);
    laptop.sendTo("Anna’s phone", "Directly");
    await laptop.chooseFiles(first);
    const card = bare.device.transfer("first.mp4");
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    const seen: string[] = [];
    const watching = (async () => {
      const began = Date.now();
      while (Date.now() - began < 60_000 && !crashed) {
        const now = await Promise.race([
          card.getByRole("progressbar").getAttribute("aria-valuenow", { timeout: 1000 }).catch(() => "-"),
          wait(3000).then(() => "no answer"),
        ]);
        seen.push(`${Math.round((Date.now() - began) / 100) / 10}s ${now}`);
        if (now === "-") break;
        await wait(300);
      }
      console.log(`While receiving: ${seen.join(", ")}; crashed ${crashed}`);
    })();
    await watching;
    expect(await bare.hashDownload("first.mp4", 60_000)).toBe(await hashFile(first));
    await expect(card.getByRole("button", { name: "Remove from list" })).toBeVisible();
    await page.evaluate(async () => {
      const kept: object[][] = [];
      for (let round = 0; round < 40; round++) {
        kept[round % 2] = Array.from({ length: 200_000 }, (_, i) => ({ i }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });

    let film = "";
    const withFilm = kind !== "quiet";
    const filmCard = bare.device.transfer("film.mp4");
    if (withFilm) {
      const other = await newDevice("computer", "Meera’s laptop");
      await other.slowDown(15_000_000);
      await other.pair(server.address, PIN);
      film = await makeFile(scratch, "film.mp4", 700_000_000);
      other.sendTo("Anna’s phone", "Directly");
      await other.chooseFiles(film);
      await filmCard.getByRole("button", { name: "Accept", exact: true }).click();
      await expect.poll(() => bare.device.progress("film.mp4"), { timeout: 60_000 }).toBeGreaterThan(1);
    } else await wait(3000);
    if (kind.startsWith("held")) {
      const count = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((done) => {
          const asked = indexedDB.open("bumblebee-direct");
          asked.onsuccess = () => done(asked.result);
        });
        const held = await new Promise<unknown[]>((done) => {
          const asked = db.transaction("chunks").objectStore("chunks").getAll();
          asked.onsuccess = () => done(asked.result);
        });
        db.close();
        (window as unknown as { probe: Probe }).probe.held = held;
        return held.length;
      });
      console.log(`holds ${count} pieces`);
    }

    const session = await page.context().newCDPSession(page);
    const used = async () => (await session.send("Storage.getUsageAndQuota", { origin })).usage;
    const memory = async () => {
      const text = await bare.shell(
        "grep -E 'MemAvailable|SwapFree' /proc/meminfo; ps -A -o PID,RSS,NAME | grep com.android.chrome",
      );
      const number = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(text)?.[1]) >> 10;
      const pages = [...text.matchAll(/(\d+)\s+(\d+)\s+com\.android\.chrome:sandboxed/g)];
      return {
        available: number("MemAvailable"),
        swapFree: number("SwapFree"),
        pages: pages.map(([, id, rss]) => ({ id, rss: Number(rss) >> 10 })),
      };
    };
    await bare.adb("logcat", "-b", "all", "-c").catch(() => {});
    const start = await page.evaluate(probe);
    const secureNow = await page.evaluate(() => isSecureContext);
    await page.evaluate(() => {
      (window as unknown as { probe: Probe }).probe.gap = 0;
    });
    const before = await memory();
    const progress: (number | string)[] = [];
    if (withFilm) progress.push(await bare.device.progress("film.mp4"));
    let last = await used();
    const usedBefore = last;
    let dropped = 0;
    let freedAfter: number | null = null;
    const samples: Awaited<ReturnType<typeof memory>>[] = [];
    const from = performance.now();
    await card.getByRole("button", { name: "Remove from list" }).click();
    const lasts = kind.startsWith("held") ? 35_000 : withFilm ? 45_000 : 90_000;
    let problem: string | null = null;
    let nextMemory = 0;
    try {
      while (performance.now() - from < lasts) {
        const now = await used();
        if (now < last) dropped += last - now;
        last = now;
        if (freedAfter === null && dropped > FIRST * 0.9) {
          freedAfter = Math.round(performance.now() - from);
          if (!kind.startsWith("held")) break;
        }
        if (performance.now() > nextMemory) {
          samples.push(await memory());
          nextMemory = performance.now() + 1000;
        }
        await wait(150);
      }
      if (withFilm) progress.push(await bare.device.progress("film.mp4").catch(() => "not running"));
    } catch (error) {
      problem = String(error).slice(0, 300);
    }
    await wait(1000);
    const after = await memory();
    const end = await page.evaluate(probe).catch(() => null);
    let film_ok: boolean | null = null;
    if (withFilm) {
      film_ok = await bare
        .hashDownload("film.mp4", 420_000)
        .then(async (hash) => hash === (await hashFile(film)))
        .catch(() => false);
      console.log(`Film: ${(await filmCard.innerText({ timeout: 3000 }).catch(String)).replaceAll("\n", " | ")}`);
    }
    const survived = await page.evaluate(probe).catch(() => null);
    const kills = (await bare.adb("logcat", "-b", "all", "-d"))
      .split("\n")
      .filter((l) => /am_kill|am_proc_died|lowmemorykiller|lmkd.*[Kk]ill|am_low_memory|OutOfMemory|Fatal signal/.test(l));
    const highest = (id?: string) =>
      Math.max(...samples.flatMap(({ pages }) => pages.filter((p) => p.id === id).map((p) => p.rss)));
    console.log(
      `RESULT ${JSON.stringify({
        ...{ kind, secure, n, secureNow, freedAfter, usedBefore, dropped, taken: end?.taken, refused: end?.refused },
        ...{ longestGap: Math.round(end?.gap ?? -1), samePage: survived?.marker === start.marker, crashed, problem },
        ...{ progress, film_ok },
        availableBefore: before.available,
        availableLowest: Math.min(...samples.map((s) => s.available)),
        swapFree: [before.swapFree, Math.min(...samples.map((s) => s.swapFree))],
        pages: before.pages.map((p) => `${p.id}: ${p.rss} -> max ${highest(p.id)} -> ${after.pages.find((q) => q.id === p.id)?.rss ?? "gone"}`),
        kills: kills.filter((l) => /lowmemorykiller|lmkd/.test(l)).length,
        lowMemoryKills: kills.filter((l) => /lowmemorykiller|lmkd/.test(l)).map((l) => l.slice(33, 160)).slice(0, 12),
        killsOfChrome: kills.filter((l) => l.includes("chrome") && !l.includes("isolated not needed") && !l.includes("am_proc_died")).slice(0, 5),
      })}`,
    );
  });
}
