import { createConnection, type Socket } from "node:net";

// Restricted RESP2 client for SET NX PX. One ordered stream per API process.
// A lost reply is ambiguous. Discard the entire pipeline and let locks expire.
export class Locks {
  private socket?: Socket;
  private queue: {
    resolve: (ok: boolean) => void;
    reject: (err: Error) => void;
  }[] = [];
  private buffer = "";
  private deadline?: NodeJS.Timeout;
  constructor(
    private host: string,
    private port: number,
    private dial: (options: {
      host: string;
      port: number;
    }) => Socket = createConnection,
  ) {}
  private reset(error: Error) {
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
    clearTimeout(this.deadline);
    this.buffer = "";
    for (const p of this.queue.splice(0)) p.reject(error);
  }
  close() {
    this.reset(new Error("closed"));
  }
  private connect() {
    const socket = this.dial({ host: this.host, port: this.port });
    this.socket = socket;
    socket.on("error", (e) => {
      if (this.socket === socket) this.reset(e);
    });
    socket.on("close", () => {
      if (this.socket === socket) this.close();
    });
    socket.on("data", (chunk) => {
      if (this.socket !== socket) return;
      this.buffer += chunk.toString("ascii");
      let end;
      while ((end = this.buffer.indexOf("\r\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        if (!this.queue.length || !["+OK", "$-1"].includes(line))
          return this.reset(new Error("Redis SET failed"));
        this.queue.shift()!.resolve(line === "+OK");
      }
      if (!this.queue.length) clearTimeout(this.deadline);
    });
    return socket;
  }
  async take(id: number, digest: string, ttl: number) {
    if (this.queue.length >= 4096) throw new Error("Redis busy");
    const socket = this.socket ?? this.connect();
    const args = ["SET", "ticket:seat:" + id, digest, "NX", "PX", String(ttl)];
    const frame =
      "*6\r\n" + args.map((x) => "$" + x.length + "\r\n" + x + "\r\n").join("");
    return new Promise<boolean>((resolve, reject) => {
      if (!this.queue.length)
        this.deadline = setTimeout(
          () => this.reset(new Error("Redis timeout")),
          5000,
        );
      this.queue.push({ resolve, reject });
      socket.write(frame);
    });
  }
}
