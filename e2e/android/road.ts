import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { connect, createServer, type Server, type Socket } from "node:net";
import { networkAddress } from "../support/bumblebee";

/**
 * Passes everything between the phone and the computer on, slowly, and counts it. It sits outside
 * the phone, so it also works while nobody is connected to Chrome's debugging port.
 */
export class Road {
  /** Bytes from the phone. */
  up = 0;
  /** Bytes to the phone. */
  down = 0;
  bytesPerSecond = Number.POSITIVE_INFINITY;
  private free = 0;
  private readonly sockets = new Set<Socket>();

  private constructor(
    private readonly server: Server,
    private readonly port: number,
  ) {
    server.on("connection", (phone) => {
      const computer = connect(this.port, networkAddress());
      let got = 0;
      const id = this.sockets.size;
      phone.on("data", (d) => {
        for (const line of d
          .toString("latin1")
          .match(/^(GET \S*files\S*|range: .*|if-range.*)/gim) ?? [])
          console.log(`road ${id} ${Math.round(performance.now())} ${line} down ${this.down}`);
      });
      computer.on("data", (d) => {
        got += d.length;
      });
      phone.on("close", () => {
        if (got > 500_000)
          console.log(`road ${id} ${Math.round(performance.now())} closed after ${got}`);
      });
      this.pass(phone, computer, (bytes) => {
        this.up += bytes;
      });
      this.pass(computer, phone, (bytes) => {
        this.down += bytes;
      });
    });
  }

  static async to(port: number): Promise<Road> {
    const server = createServer();
    server.listen(0, "0.0.0.0");
    await once(server, "listening");
    return new Road(server, port);
  }

  get address(): string {
    return `http://${networkAddress()}:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.close();
    for (const socket of this.sockets) socket.destroy();
  }

  private pass(from: Socket, to: Socket, count: (bytes: number) => void): void {
    this.sockets.add(from);
    from.on("data", (data) => {
      count(data.length);
      from.pause();
      const now = performance.now();
      this.free = Math.max(now, this.free) + (data.length / this.bytesPerSecond) * 1000;
      const accepted = to.write(data);
      setTimeout(() => {
        if (accepted || !to.writableNeedDrain) from.resume();
        else to.once("drain", () => from.resume());
      }, this.free - now);
    });
    from.on("end", () => to.end());
    from.on("error", () => to.destroy());
    from.on("close", () => {
      this.sockets.delete(from);
      to.destroySoon();
    });
  }
}
