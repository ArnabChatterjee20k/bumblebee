import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";

function findBinary(): string {
  const target = resolve(import.meta.dirname, "../../target");
  const name = process.platform === "win32" ? "bumblebee.exe" : "bumblebee";
  const candidates = [
    process.env.BUMBLEBEE_BIN,
    join(target, "release", name),
    join(target, "debug", name),
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error("There is no bumblebee yet. Run: npm run build && cargo build");
  return found;
}

/** This computer as the phones on the network see it. */
export const networkAddress = () =>
  Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)?.address ?? "127.0.0.1";

/** Where bumblebee runs. */
export interface Host {
  /** What to start. */
  program: string;
  /** Its address as the phones see it. */
  address: string;
}

export const thisComputer = (): Host => ({ program: findBinary(), address: networkAddress() });

/** One run of the real program. */
export class Bumblebee {
  private output = "";

  private constructor(
    private readonly process: ChildProcess,
    private readonly host: Host,
  ) {
    const collect = (text: Buffer) => {
      this.output += text;
    };
    process.stdout?.on("data", collect);
    process.stderr?.on("data", collect);
  }

  /** Starts it and waits until it is ready. `configDir` keeps it away from the person's own settings. */
  static async start(
    host: Host,
    args: string[],
    configDir: string,
    settings: Record<string, string> = {},
  ): Promise<Bumblebee> {
    const child = spawn(host.program, args, {
      env: { ...process.env, ...settings, BUMBLEBEE_CONFIG_DIR: configDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const bumblebee = new Bumblebee(child, host);
    await new Promise<void>((ready, failed) => {
      child.once("error", failed);
      child.once("exit", (code) =>
        failed(new Error(`bumblebee stopped with ${code}:\n${bumblebee.output}`)),
      );
      child.stdout?.on("data", () => {
        if (bumblebee.output.includes("Press Ctrl-C to stop.")) ready();
      });
    });
    return bumblebee;
  }

  get timeline(): string[] {
    return this.output.split("\n").filter((line) => line.startsWith("@"));
  }

  /** The link printed for this computer. */
  get ownerLink(): string {
    return this.printed(/http\S+#owner=\S+/);
  }

  /** The link behind the QR code. */
  get joinLink(): string {
    return this.printed(/http\S+#join=\S+/);
  }

  /** What a phone opens: plain http on the network address, where browsers offer less. */
  get address(): string {
    return `http://${this.host.address}:${this.port}`;
  }

  get port(): number {
    return Number(this.printed(/(?<=http:\/\/[\d.]+:)\d+/));
  }

  /** As a power cut would: no time to finish anything. */
  async kill(): Promise<void> {
    if (this.process.exitCode !== null || this.process.signalCode !== null) return;
    this.process.kill("SIGKILL");
    await once(this.process, "exit");
  }

  private printed(pattern: RegExp): string {
    const found = pattern.exec(this.output)?.[0];
    if (!found) throw new Error(`bumblebee did not print ${pattern}`);
    return found;
  }
}
