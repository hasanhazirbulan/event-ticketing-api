import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { api, type DB } from "./api.js";
import { database, redis } from "./services.js";

export async function harness() {
  const embedded = !process.env.DATABASE_URL;
  const local = embedded ? new PGlite() : null;
  if (local) await local.exec(await readFile("schema.sql", "utf8"));
  const pool = local ? null : database();
  const db: DB = local ?? pool!;
  const locks = redis();
  const held = new Map<number, string>();
  const handler = api(
    db,
    local
      ? {
          async take(id, digest) {
            if (held.has(id)) return false;
            held.set(id, digest);
            return true;
          },
          async release(id, digest) {
            if (held.get(id) !== digest) return false;
            return held.delete(id);
          },
        }
      : locks,
  );
  // Keep each warm-up response open so fetch must reserve a distinct socket.
  const pending: ServerResponse[] = [];
  const server = createServer((req, res) => {
    if (req.url !== "/warmup") return handler(req, res);
    pending.push(res);
    res.flushHeaders();
  });
  let base = "";
  if (!local) {
    server.listen(0, "127.0.0.1", 2048);
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  }
  async function warmup(count: number) {
    if (local) return;
    const clients: Response[] = [];
    for (let i = 0; i < count; i += 50) {
      clients.push(...await Promise.all(
        Array.from({ length: Math.min(50, count - i) }, () =>
          fetch(base + "/warmup", { signal: AbortSignal.timeout(30000) }),
        ),
      ));
    }
    for (const res of pending.splice(0)) res.end();
    await Promise.all(clients.map((r) => r.text()));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  async function post(id: number, token?: string, key?: string) {
    const url = "/seats/" + id + (token ? "/checkout" : "/hold");
    const headers: Record<string, string> = {};
    if (token) headers.authorization = "Bearer " + token;
    if (key) headers["idempotency-key"] = key;
    if (!local) {
      const r = await fetch(base + url, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(30000),
      });
      return { status: r.status, body: (await r.json()) as any };
    }
    let status = 0,
      body;
    await handler(
      { method: "POST", url, headers } as IncomingMessage,
      {
        writeHead(n: number) {
          status = n;
        },
        end(s: string) {
          body = JSON.parse(s);
        },
      } as ServerResponse,
    );
    return { status, body };
  }
  async function seat() {
    return (
      await db.query(`WITH e AS (INSERT INTO events(title,starts_at) VALUES('Race test',now()+interval '1 day') RETURNING id)
 INSERT INTO seats(event_id,label,price_cents) SELECT id,'R1',3500 FROM e RETURNING id`)
    ).rows[0].id as number;
  }
  async function close() {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
    locks.close();
    await pool?.end();
    await local?.close();
  }
  return { warmup, post, seat, db, close, embedded };
}
