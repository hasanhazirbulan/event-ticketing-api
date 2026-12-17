import type { RequestListener } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { Locks } from "./redis.js";
export interface DB {
  query(sql: string, args?: unknown[]): Promise<{ rows: any[] }>;
}
const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function api(
  db: DB,
  locks: Pick<Locks, "take" | "release">,
  ttl = 120000,
): RequestListener {
  return async (req, res) => {
    const send = (
      status: number,
      data: unknown,
      headers: Record<string, string> = {},
    ) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...headers,
      });
      res.end(JSON.stringify(data));
    };
    const bad = () => send(400, { error: "invalid_request" });
    const conflict = () =>
      send(409, { error: "unavailable_or_conflicting_request" });
    const notAllowed = (allow: string) =>
      send(405, { error: "method_not_allowed" }, { allow });
    try {
      // Route on the path alone; the API takes no query parameters.
      const path = (req.url ?? "").split("?", 1)[0];
      if (path === "/events") {
        if (req.method !== "GET") return notAllowed("GET");
        return send(
          200,
          (await db.query("SELECT * FROM events ORDER BY id")).rows,
        );
      }
      const match =
        /^\/(?:events\/([1-9]\d{0,9})\/seats|seats\/([1-9]\d{0,9})\/(hold|checkout))$/.exec(
          path,
        );
      if (!match) return send(404, { error: "not_found" });
      const id = Number(match[1] ?? match[2]);
      const action = match[3] ?? "seats";
      const allow = action === "seats" ? "GET" : "POST";
      if (req.method !== allow) return notAllowed(allow);
      if (id > 2147483647) return bad();
      if (action === "seats") {
        return send(
          200,
          (
            await db.query(
              `SELECT id,label,price_cents,CASE WHEN sold THEN 'sold' WHEN expires_at>clock_timestamp() THEN 'held' ELSE 'available' END AS status FROM seats WHERE event_id=$1 ORDER BY id`,
              [id],
            )
          ).rows,
        );
      }
      if (action === "hold") {
        const token = randomBytes(32).toString("hex");
        const digest = hash(token);
        if (!(await locks.take(id, digest, ttl))) return conflict();
        // PostgreSQL decides the hold. If it grants none, return the Redis key
        // so the seat is not blocked for a full TTL with no holder.
        const free = () =>
          locks
            .release(id, digest)
            .catch((e: Error) => console.error("release:", e.message));
        let rows: any[];
        try {
          ({ rows } = await db.query(
            `UPDATE seats SET hold_digest=$2,expires_at=clock_timestamp()+$3::int*interval '1 millisecond'
 WHERE id=$1 AND NOT sold AND (expires_at IS NULL OR expires_at<=clock_timestamp()) RETURNING expires_at`,
            [id, digest, ttl],
          ));
        } catch (e) {
          await free();
          throw e;
        }
        if (!rows.length) {
          await free();
          return conflict();
        }
        return send(201, { token, ...rows[0] });
      }
      const key = req.headers["idempotency-key"];
      const auth = req.headers.authorization;
      if (
        typeof key !== "string" ||
        !uuid.test(key) ||
        !auth ||
        !/^Bearer [a-f0-9]{64}$/.test(auth)
      )
        return bad();
      const { rows } = await db.query("SELECT * FROM checkout($1,$2,$3)", [
        id,
        hash(auth.slice(7)),
        key,
      ]);
      if (!rows.length) return conflict();
      const { replay, ...receipt } = rows[0];
      return send(replay ? 200 : 201, receipt);
    } catch (e) {
      console.error((e as Error).message);
      // A response that already started cannot change status; just close it.
      if (res.headersSent) res.destroy();
      else send(503, { error: "temporarily_unavailable" });
    }
  };
}
