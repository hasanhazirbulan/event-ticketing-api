import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness } from "./harness.js";
const h = await harness();
try {
  console.log(
    h.embedded
      ? "Embedded PostgreSQL, simulated lock, direct handlers"
      : "HTTP + PostgreSQL + Redis",
  );
  const id = await h.seat();
  const buyers = 1000;
  await h.warmup(buyers);
  const start = performance.now();
  const results = await Promise.all(
    Array.from({ length: buyers }, () => h.post(id)),
  );
  const winners = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  console.log({
    winners: winners.length,
    conflicts: conflicts.length,
    elapsedMs: Math.round(performance.now() - start),
  });
  assert.equal(winners.length, 1);
  assert.equal(conflicts.length, 999);
  const key = randomUUID();
  const receipts = await Promise.all(
    Array.from({ length: 100 }, () => h.post(id, winners[0].body.token, key)),
  );
  assert.equal(receipts.filter((r) => r.status === 201).length, 1);
  assert.equal(receipts.filter((r) => r.status === 200).length, 99);
  for (const r of receipts) assert.deepEqual(r.body, receipts[0].body);
  const counts = await h.db.query(
    "SELECT count(*)::int AS orders,count(c.order_id)::int AS charges FROM orders o LEFT JOIN charges c ON c.order_id=o.id WHERE seat_id=$1",
    [id],
  );
  assert.deepEqual(counts.rows[0], { orders: 1, charges: 1 });
  console.log("100 checkouts, 1 order, 1 simulated charge");
} finally {
  await h.close();
}
