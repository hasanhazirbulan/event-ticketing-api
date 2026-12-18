# One Seat · Event Ticketing API

[![Ticketing CI](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/ci.yml/badge.svg)](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/ci.yml)
**TypeScript · Node.js · PostgreSQL 17 · Redis 7 · Docker**

I built this API to answer two questions. Who gets the last seat when 1,000 buyers click at once? And if the winner loses the checkout response, can they safely try again?

![Animated race showing 1,000 hold attempts, one winner, 99 receipt replays and one simulated charge](docs/seat-race.gif)

*Illustrated replay of [GitHub Actions run 49545468563](https://github.com/hasanhazirbulan/event-ticketing-api/actions/runs/49545468563). The animation slows down the sequence. The live HTTP hold race took 333 ms after connection setup.*

| Test | Requests | Verified outcome |
| --- | ---: | --- |
| Compete for seat R1 | 1,000 | 1 hold granted, 999 conflicts |
| Retry the winning checkout | 100 | 1 new receipt, 99 identical replays |
| Inspect PostgreSQL | | 1 order, 1 simulated charge |

[Run the demo](#try-a-booking) · [How I built it](#how-i-built-it) · [Run the race](#reproduce-the-race) · [Customize it](#what-you-can-change) · [Roadmap](#what-id-improve-next)

**Scope** — One seat per order, USD cents, a two-minute hold and a simulated payment ledger. There are no accounts or external card payments. Anyone holding the token can buy the seat. Keep it private.

## Project retrospective

**Problem.** Concurrent bookings and retried checkouts can duplicate inventory and charges.

**Engineering decision & trade-off.** Use expiring Redis holds and PostgreSQL transaction/constraint correctness; replay saved receipts for identical keys.

**What changed / evidence.** Documented CI race: 1/1,000 holds won; 999 conflicts, 1 receipt and 99 replays, 1 simulated charge. Existing connections only.

**What I would do differently today.** Benchmark cold connections and multiple replicas, inject failures, authenticate buyers and reconcile real payment-provider timeouts.


## Try a booking

Run from this directory with Docker Compose v2. The demo binds to localhost. A fresh database gets one event and 50 seats. The shell examples use curl, jq and uuidgen.

```sh
docker compose up --build -d --wait
base=http://127.0.0.1:3000
curl -fsS "$base/events"
curl -fsS "$base/events/1/seats" | jq '.[0:3]'
seat=1
token=$(curl -fsS -X POST "$base/seats/$seat/hold" | jq -er .token)
key=$(uuidgen)
for attempt in 1 2; do
  curl -i -X POST "$base/seats/$seat/checkout" \
    -H "Authorization: Bearer $token" \
    -H "Idempotency-Key: $key"
  echo
done
```

Expect HTTP 201 followed by 200 with identical `order_id` and `amount_cents`. Use a different available seat for another purchase. No request bodies are required. `docker compose down` stops the services and retains orders. Initialization SQL runs only on first volume creation.

| Request | Success | Failure |
| --- | --- | --- |
| GET /events | 200 event list | 503 database unavailable |
| GET /events/:id/seats | 200 seat list, empty for unknown events | 400 oversized ID |
| POST /seats/:id/hold | 201 token and expires_at | 409 unknown, held or sold |
| POST /seats/:id/checkout | 201 receipt or 200 replay | 400 malformed credentials, 409 expired, mismatched or sold |

A known path with the wrong method returns 405 with an `Allow` header. Any other path returns 404. Query strings are ignored.

After an ambiguous checkout error or 503, retry with the **same seat, token and UUID**. Only committed orders consume keys. A lost hold response requires waiting for expiry.

## How I built it

```mermaid
flowchart LR
    B[Buyer] -->|Hold| A[Node.js API]
    A -->|SET NX PX| R[(Redis)]
    R -->|Lock granted| H[Conditional seat update]
    H --> P[(PostgreSQL)]
    B -->|Token + UUID| C[Checkout]
    C -->|One transaction| P
    P -->|New or saved receipt| B
```

### 1. Start with the database guarantee

I made each physical seat unique within its event and each sold seat unique in the orders table. Even if two API instances disagree about Redis state, PostgreSQL rejects a second order for the same seat. The [schema and checkout function](schema.sql) keep these rules together.

```mermaid
erDiagram
    EVENTS ||--o{ SEATS : offers
    SEATS ||--o| ORDERS : reserves
    ORDERS ||--|| CHARGES : records
    SEATS {
        int id PK
        int event_id FK
        text label
        int price_cents
        text hold_digest
        timestamptz expires_at
        boolean sold
    }
    ORDERS {
        uuid id PK
        int seat_id UK
        uuid request_key UK
        text hold_digest
    }
```

### 2. Give the winner a short window to pay

The [HTTP handler](src/api.ts) generates a random 32-byte token. The [Redis client](src/redis.ts) tries `SET ticket:seat:<id> <digest> NX PX 120000`. A competing buyer gets HTTP 409 while the key exists. The winner receives the raw token only after a conditional SQL update confirms the seat is unsold and has no active hold.

Redis and PostgreSQL store only the SHA-256 digest. If Redis loses its key, the SQL hold still protects the buyer. If PostgreSQL refuses the hold or the update fails, the API deletes the Redis key with a compare-and-delete script, so a failed attempt does not block the seat. If Redis keeps a stale key, buyers may have to wait for its TTL. PostgreSQL checks expiry using its own clock.

### 3. Make a lost response recoverable

Suppose checkout commits just before the buyer's connection drops. On retry, PostgreSQL takes a transaction advisory lock for the UUID and looks up the saved order. A matching seat and token return the original receipt, even after the hold expires. Reusing that UUID with another seat or token returns 409.

For a new key, checkout locks the seat row, checks ownership and expiry, then marks the seat sold and inserts the order and simulated charge. All three writes commit together. The [rollback test](src/test.ts) deliberately rejects a charge and confirms the buyer can retry with the same key.

### 4. Fix the first load-test failure

The first local burst hit `ECONNRESET` at request index 128 while opening connections. That meant the test failed before every buyer could reach the booking code. I changed the [test harness](src/harness.ts) to open sockets in groups of 50, then release all 1,000 hold requests together. The [race assertions](src/load.ts) fail on transport errors, extra winners, missing conflicts, mismatched receipts or duplicate ledger entries.

## Reproduce the race

Use a disposable Compose project so test events stay out of the demo.

```sh
docker compose -p ticket-race run --build --rm check
docker compose -p ticket-race down
```

The check container runs embedded tests, then tests against PostgreSQL 17 and Redis 7, then starts an HTTP server on an ephemeral port with the same handler and services as the API. It first opens 1,000 HTTP connections in batches of 50 to avoid overflowing the OS listen queue. The timed phase launches 1,000 concurrent hold requests against one fresh seat, then 100 concurrent checkouts with the winning token and one UUID. Assertions require exactly one hold, 999 conflicts, one new receipt, 99 replays and one persisted order and charge. Transport failures fail the run. This measures contention on established connections. A burst of 1,000 new TCP connections can still overflow a small OS listen queue. Allow at least 2,100 open files for the combined client and server process. GitHub Actions also checks the seeded production image.

### Local verification

Two runs on macOS with Node 23.5, PostgreSQL 17.0 and Redis 7.4.2 each produced one winning hold and 999 conflicts. The hold phases took 159 ms and 157 ms, excluding connection setup. Each checkout race returned one new receipt and 99 replays with one stored charge. These timings describe the local machine only.

### Embedded tests

For a quick local check with Node 24 and DATABASE_URL unset:

```sh
npm ci
npm run build
npm test
npm run load
```

This mode invokes handlers directly with PGlite and an in-memory lock. It exercises the SQL and failure paths, including a deliberate charge constraint violation. It cannot measure socket capacity or database contention across connections. The live Redis expiry test runs only in service mode. Test and load commands create fixtures, so use only a test database.

## What you can change

| Goal | Where to edit | What to check |
| --- | --- | --- |
| Change the event, capacity or ticket price | [seed.sql](seed.sql) | The demo creates 50 seats at $25 each on first initialization. Update the seat count in [CI](.github/workflows/ci.yml) too. Existing volumes keep their data. |
| Shorten the hold | [src/api.ts](src/api.ts) | The default `ttl` is 120000 milliseconds. It feeds both stores. Test expiry and rebooking together. |
| Point to other services | [compose.yaml](compose.yaml) and [src/services.ts](src/services.ts) | Set `DATABASE_URL`, `REDIS_HOST` and `REDIS_PORT`. Use a disposable database for tests. |
| Increase contention | [src/load.ts](src/load.ts) | Change `buyers` and the expected conflict count to match. Allow two sockets per buyer plus headroom. |
| Tune database concurrency | [src/services.ts](src/services.ts) | The pool allows 20 connections per API process. Budget for every replica and leave room for maintenance. |

## What I'd improve next

1. **Test cold connections and multiple replicas.** Run an external load generator through a reverse proxy, track connection failures and p95/p99 latency, then restart Redis during a race. Verify order and charge counts directly in PostgreSQL.
2. **Protect buyer identity.** Bind holds and receipts to authenticated accounts, rate-limit hold attempts and enforce event sales windows. Replace demo credentials and enable TLS before exposing the API publicly.
3. **Integrate real payments.** Persist a payment intent and outbox event in one transaction. Use the order ID as the provider idempotency key and reconcile timeouts before releasing inventory. The current SQL ledger only proves local debit uniqueness.
4. **Support group bookings.** Add order line items with a unique seat constraint. Lock seats in a consistent order and test that a conflict on one seat rolls back the entire group.
