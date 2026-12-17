import { createConnection, type Socket } from "node:net";

// Restricted RESP2 client for SET NX PX and a compare-and-delete script.
// One ordered stream per API process. A lost reply is ambiguous: discard the
// entire pipeline and let locks expire.
const replies: Record<string, boolean> = {
  "+OK": true, // SET NX succeeded
  "$-1": false, // SET NX found an existing key
  ":1": true, // release deleted our key
  ":0": false, // release found no key or another owner's key
};
// Delete the key only while it still holds this request's digest.
const release =
  "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0";
const timeout = 5000;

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
  // Fail the pipeline only when Redis stops replying, not when it stays busy.
  private arm() {
    clearTimeout(this.deadline);
    if (this.queue.length)
      this.deadline = setTimeout(
        () => this.reset(new Error("Redis timeout")),
        timeout,
      );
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
      let progressed = false;
      while ((end = this.buffer.indexOf("\r\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        if (!this.queue.length || !(line in replies))
          return this.reset(new Error("Redis command failed"));
        this.queue.shift()!.resolve(replies[line]);
        progressed = true;
      }
      if (progressed) this.arm();
    });
    return socket;
  }
  private send(args: string[]) {
    if (this.queue.length >= 4096) throw new Error("Redis busy");
    const socket = this.socket ?? this.connect();
    const frame =
      "*" +
      args.length +
      "\r\n" +
      args
        .map((x) => "$" + Buffer.byteLength(x) + "\r\n" + x + "\r\n")
        .join("");
    return new Promise<boolean>((resolve, reject) => {
      this.queue.push({ resolve, reject });
      if (this.queue.length === 1) this.arm();
      socket.write(frame);
    });
  }
  async take(id: number, digest: string, ttl: number) {
    return this.send([
      "SET",
      "ticket:seat:" + id,
      digest,
      "NX",
      "PX",
      String(ttl),
    ]);
  }
  async release(id: number, digest: string) {
    return this.send(["EVAL", release, "1", "ticket:seat:" + id, digest]);
  }
}
