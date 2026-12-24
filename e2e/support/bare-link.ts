import { spawn } from "node:child_process";
import { once } from "node:events";
import type { WifiDevice } from "./wifi";

const PORT = 5201;

const RECEIVE = `
  let start = 0, bytes = 0;
  const server = require("node:net").createServer((socket) => {
    socket.on("data", (data) => { start ||= performance.now(); bytes += data.length; });
    socket.on("end", () => {
      console.log(String(bytes / ((performance.now() - start) / 1000)));
      process.exit();
    });
  });
  server.listen(${PORT}, () => console.log("ready"));`;

const SEND = `
  const [address, bytes] = process.argv.slice(1);
  const socket = require("node:net").connect(${PORT}, address, () => {
    const piece = Buffer.alloc(1 << 20);
    let left = Number(bytes);
    const write = () => {
      while (left > 0) {
        left -= piece.length;
        if (!socket.write(piece)) return socket.once("drain", write);
      }
      socket.end();
    };
    write();
  });`;

/** Bytes per second of one plain TCP connection: what is there to be used. */
export async function bareSpeed(from: WifiDevice, to: WifiDevice, bytes: number): Promise<number> {
  const node = (device: WifiDevice, ...args: string[]) =>
    spawn(device.startScript(process.execPath), ["-e", ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
  const receiver = node(to, RECEIVE);
  try {
    let output = "";
    receiver.stdout.on("data", (text) => {
      output += text;
    });
    await once(receiver.stdout, "data");
    const ended = once(receiver, "close");
    const sender = node(from, SEND, to.address, String(bytes));
    const [code] = await once(sender, "close");
    if (code !== 0) throw new Error(`The sender stopped with ${code}`);
    await ended;
    return Number(output.split("\n")[1]);
  } finally {
    receiver.kill();
  }
}
