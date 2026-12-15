# One Seat • Event Ticketing API

What happens when 1,000 people click the same seat? Redis filters contenders, PostgreSQL determines ownership, and checkout returns the same receipt if a buyer loses the first response.

**Scope** • One seat per order, USD cents, a two-minute lease and a simulated payment ledger. No external card processor or user accounts. Anyone with a valid hold token can buy that seat. Keep it private.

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

After an ambiguous checkout error or 503, retry with the **same seat, token and UUID**. Only committed orders consume keys. A lost hold response requires waiting for expiry.

## Why two buyers cannot commit the same seat

1. Redis runs `SET ticket:seat:<id> <digest> NX PX 120000`. Only a positive reply proceeds. The client drops pending requests on connection loss. TTL cleanup avoids an old client deleting a newer lock.
2. A conditional SQL update rejects sold seats and unexpired holds, even after Redis eviction. Only SHA-256 digests are stored. The database clock sets the authoritative expiry. A stale Redis lock can delay availability until its TTL runs out.
3. A single PostgreSQL function runs inside the calling statement's transaction at READ COMMITTED. A transaction advisory lock serializes retries by key. A matching receipt is replayed before checking expiry. Different keys contend on the seat row. Ownership and expiry are checked after taking that lock.
4. The sale, order and ledger entry commit together. Unique seat and request keys on orders plus the charge primary key enforce cardinality. A failed ledger write rolls everything back.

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

## Deployment boundaries

The Compose credentials and plain Redis connection are for a private demo network. Before public use, add authentication, per-buyer limits, TLS, secret management and sales-window rules. For real payments, persist payment intents and an outbox, use the order ID as the processor idempotency key and reconcile provider outcomes before releasing inventory. A local SQL transaction alone cannot guarantee exactly-once remote payments.
