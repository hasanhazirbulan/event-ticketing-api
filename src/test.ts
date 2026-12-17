import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
const { db, seat, post, close, embedded } = await harness();
after(close);
async function held() {
  const id = await seat();
  const r = await post(id);
  assert.equal(r.status, 201);
  return { id, token: r.body.token as string };
}
test("invalid key and wrong holder cannot consume a hold", async () => {
  const { id, token } = await held();
  assert.equal((await post(id, token, "invalid")).status, 400);
  assert.equal((await post(id, "0".repeat(64), randomUUID())).status, 409);
  assert.equal((await post(id, token, randomUUID())).body.amount_cents, 3500);
});
// A lock stub that also fits the API once holds release their Redis key.
const noLocks = { take: async () => false, release: async () => false };

test("routing ignores query strings and rejects wrong methods with 405", async () => {
  const { api } = await import("./api.js");
  const handler = api(
    { query: async () => ({ rows: [] }) },
    noLocks,
  );
  const call = async (method: string, url: string) => {
    let status = 0;
    let headers: Record<string, string> = {};
    await handler(
      { method, url, headers: {} } as any,
      {
        writeHead(n: number, h: Record<string, string>) {
          status = n;
          headers = h;
        },
        end() {},
      } as any,
    );
    return { status, allow: headers.allow };
  };
  assert.equal((await call("GET", "/events?page=2")).status, 200);
  assert.equal((await call("GET", "/events/1/seats?x=1")).status, 200);
  assert.deepEqual(await call("POST", "/events"), { status: 405, allow: "GET" });
  assert.deepEqual(await call("GET", "/seats/1/hold"), { status: 405, allow: "POST" });
  assert.deepEqual(await call("DELETE", "/seats/1/checkout"), { status: 405, allow: "POST" });
  assert.equal((await call("POST", "/events/1/hold")).status, 404);
  assert.equal((await call("GET", "/nope")).status, 404);
});

test("an error after the response started closes it instead of crashing", async () => {
  const { api } = await import("./api.js");
  const handler = api(
    { query: async () => ({ rows: [] }) },
    noLocks,
  );
  let destroyed = false;
  let writes = 0;
  await handler(
    { method: "GET", url: "/events", headers: {} } as any,
    {
      headersSent: false,
      writeHead() {
        writes++;
        this.headersSent = true;
      },
      end() {
        throw new Error("socket gone");
      },
      destroy() {
        destroyed = true;
      },
    } as any,
  );
  assert.equal(writes, 1);
  assert.ok(destroyed);
});

test("expired token fails", async () => {
  const { id, token } = await held();
  await db.query(
    "UPDATE seats SET expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  assert.equal((await post(id, token, randomUUID())).status, 409);
});
test("lost Redis lock cannot replace an active SQL hold or resell a seat", async () => {
  const id = await seat();
  await db.query(
    "UPDATE seats SET hold_digest='prior',expires_at=now()+interval '1 minute' WHERE id=$1",
    [id],
  );
  assert.equal((await post(id)).status, 409);
  const sold = await seat();
  await db.query("UPDATE seats SET sold=true WHERE id=$1", [sold]);
  assert.equal((await post(sold)).status, 409);
});
test("same key across different seats yields only one purchase", async () => {
  const a = await held(),
    b = await held(),
    key = randomUUID();
  const results = await Promise.all(
    [a, b].map((x) => post(x.id, x.token, key)),
  );
  assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
});
test("different keys cannot buy the same seat twice", async () => {
  const { id, token } = await held();
  const results = await Promise.all(
    Array.from({ length: 10 }, () => post(id, token, randomUUID())),
  );
  assert.equal(results.filter((x) => x.status === 201).length, 1);
  assert.equal(results.filter((x) => x.status === 409).length, 9);
});
test(
  "failed simulated debit rolls back sale and key",
  { skip: !embedded },
  async () => {
    const { id, token } = await held(),
      key = randomUUID();
    await db.query(
      "ALTER TABLE charges ADD CONSTRAINT test_decline CHECK(amount_cents<>3500) NOT VALID",
    );
    try {
      assert.equal((await post(id, token, key)).status, 503);
    } finally {
      await db.query("ALTER TABLE charges DROP CONSTRAINT test_decline");
    }
    assert.equal((await post(id, token, key)).status, 201);
  },
);

import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { Locks } from "./redis.js";

test("Redis client matches fragmented and batched replies to the right buyers", async () => {
  const frames: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    write(s: string) {
      frames.push(s);
    },
    destroy() {},
  });
  const locks = new Locks("fake", 6379, () => socket as unknown as Socket);
  const replies = Promise.all(
    [1, 2, 3].map((n) => locks.take(42, String(n), 120000)),
  );
  assert.equal(
    frames[0],
    "*6\r\n$3\r\nSET\r\n$14\r\nticket:seat:42\r\n$1\r\n1\r\n$2\r\nNX\r\n$2\r\nPX\r\n$6\r\n120000\r\n",
  );
  socket.emit("data", Buffer.from("+O"));
  socket.emit("data", Buffer.from("K\r\n$-1\r\n$-1\r\n"));
  assert.deepEqual(await replies, [true, false, false]);
  const pending = locks.take(43, "4", 120000);
  socket.emit("close");
  await assert.rejects(pending);
});

test(
  "a real expired Redis lock and SQL lease permit a new owner",
  { skip: embedded },
  async () => {
    const { redis } = await import("./services.js");
    const locks = redis();
    const id = await seat();
    try {
      assert.ok(await locks.take(id, "old", 100));
      await db.query(
        "UPDATE seats SET hold_digest='old',expires_at=now()+interval '100 milliseconds' WHERE id=$1",
        [id],
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal((await post(id)).status, 201);
    } finally {
      locks.close();
    }
  },
);

test("a committed receipt is bound to both the key and the original token", async () => {
  const { id, token } = await held();
  const key = randomUUID();
  const first = await post(id, token, key);
  assert.equal(first.status, 201);
  assert.equal((await post(id, "f".repeat(64), key)).status, 409);
  const retry = await post(id, token, key);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, first.body);
});

function fakeRedis() {
  const frames: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    write(s: string) {
      frames.push(s);
    },
    destroy() {},
  });
  const locks = new Locks("fake", 6379, () => socket as unknown as Socket);
  const reply = (s: string) => socket.emit("data", Buffer.from(s));
  return { frames, locks, reply };
}

test("Redis timeout restarts on each reply and still fires when Redis stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { locks, reply } = fakeRedis();
  const a = locks.take(1, "a", 120000);
  t.mock.timers.tick(3000);
  const b = locks.take(2, "b", 120000);
  t.mock.timers.tick(1000);
  reply("+OK\r\n");
  assert.equal(await a, true);
  // 8.5 s after the queue became busy, but only 4.5 s since the last reply.
  t.mock.timers.tick(4500);
  reply("$-1\r\n");
  assert.equal(await b, false);
  const stalled = locks.take(3, "c", 120000);
  t.mock.timers.tick(5000);
  await assert.rejects(stalled, /Redis timeout/);
});

test("Redis release deletes only the caller's key", async () => {
  const { frames, locks, reply } = fakeRedis();
  const released = Promise.all([locks.release(42, "d1"), locks.release(42, "d2")]);
  assert.match(frames[0], /^\*5\r\n\$4\r\nEVAL\r\n/);
  assert.match(frames[0], /\$1\r\n1\r\n\$14\r\nticket:seat:42\r\n\$2\r\nd1\r\n$/);
  reply(":1\r\n:0\r\n");
  assert.deepEqual(await released, [true, false]);
});

test("a hold refused by PostgreSQL releases the Redis lock", async () => {
  const id = await seat();
  await db.query(
    "UPDATE seats SET hold_digest='prior',expires_at=now()+interval '1 minute' WHERE id=$1",
    [id],
  );
  assert.equal((await post(id)).status, 409);
  await db.query(
    "UPDATE seats SET expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  // Before the fix, the refused attempt kept the Redis key for 2 minutes.
  assert.equal((await post(id)).status, 201);
});

test("a hold that fails in PostgreSQL releases its own Redis lock", async () => {
  const { api } = await import("./api.js");
  const calls: string[] = [];
  let failRelease = false;
  const handler = api(
    {
      async query() {
        throw new Error("database down");
      },
    },
    {
      async take(id, digest) {
        calls.push(`take ${id} ${digest}`);
        return true;
      },
      async release(id, digest) {
        calls.push(`release ${id} ${digest}`);
        if (failRelease) throw new Error("redis down");
        return true;
      },
    },
  );
  const call = async () => {
    let status = 0;
    await handler(
      { method: "POST", url: "/seats/7/hold", headers: {} } as any,
      { writeHead: (n: number) => (status = n), end() {} } as any,
    );
    return status;
  };
  assert.equal(await call(), 503);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], calls[0].replace("take", "release"));
  failRelease = true;
  assert.equal(await call(), 503);
});
