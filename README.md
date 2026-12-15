# One Seat · Ticketing API & Support Agent

[![Ticketing CI](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/ci.yml/badge.svg)](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/ci.yml)
[![Support evaluation](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/support.yml/badge.svg)](https://github.com/hasanhazirbulan/event-ticketing-api/actions/workflows/support.yml)

**1,000 buyers. One seat. One charge.**

A buyer wins the last seat, clicks **Pay**, and loses the connection. Did the booking go through?

One Seat lets the buyer retry checkout safely or ask a support agent to verify the receipt. PostgreSQL enforces one order per seat. The agent reads that same order record and uses Claude for questions about the documentation.

[Explore the agent](#support-agent) · [Book a seat](#try-a-booking) · [Run the race](#reproduce-the-race) · [Inspect the 100 questions](support/cases.txt)

| Service | Stack |
| --- | --- |
| Ticketing | TypeScript · Node.js · PostgreSQL 17 · Redis 7 |
| Support | Python · FastAPI · LangGraph · Claude API · pgvector · Langfuse |

![Animated race showing 1,000 hold attempts, one winner, 99 receipt replays and one simulated charge](docs/seat-race.gif)

*Illustrated replay of [GitHub Actions run 49545468563](https://github.com/hasanhazirbulan/event-ticketing-api/actions/runs/49545468563). The animation slows down the sequence. The live HTTP hold race took 333 ms after connection setup.*

| Test | Requests | Verified outcome |
| --- | ---: | --- |
| Compete for seat R1 | 1,000 | 1 hold granted, 999 conflicts |
| Retry the winning checkout | 100 | 1 new receipt, 99 identical replays |
| Inspect PostgreSQL | | 1 order, 1 simulated charge |

**Scope** — One seat per order, USD cents, a two-minute hold and a simulated payment ledger. There are no accounts or external card payments. Anyone holding the token can buy the seat. Keep it private.

## Support agent

Three requests illustrate where the agent gets its answers.

| Customer asks | What happens |
| --- | --- |
| “Can I retry checkout after a 503?” | Claude drafts an answer from retrieved passages. The service verifies the supporting quote and returns a source link. |
| “Did my booking go through?” | The customer supplies the order ID and original hold token in separate fields. A matching record returns the event, seat and simulated total without calling Claude. |
| “Can a person review this?” | The service saves a ticket in PostgreSQL and returns a reference ID. Staff can list and resolve tickets. |

```mermaid
flowchart LR
    A["POST /ask"] --> B{LangGraph}
    B -->|Documentation| C["pgvector · top 5"]
    C -->|Relevant passages| D[Claude]
    D --> E{"Confidence ≥ 0.8<br/>and exact quote?"}
    E -->|Yes| F["Answer + citation"]
    B -->|Receipt| G{"Order ID + token<br/>match?"}
    G -->|Yes| H[Verified receipt]
    B -->|Human requested| I[Staff queue]
    C -->|Weak evidence| I
    E -->|No| I
    G -->|No| I
    style F fill:#dcfce7,stroke:#15803d,color:#14532d
    style H fill:#dcfce7,stroke:#15803d,color:#14532d
    style I fill:#fef3c7,stroke:#b45309,color:#78350f
```

The [indexer](support/indexer.py) combines this guide with six official [Redis command references](https://redis.io/docs/latest/commands/). It uses hashed word counts and cosine similarity. Exact technical terms work well with this approach, while paraphrases can be harder to retrieve. Langfuse records request latency and Claude token usage for model-based cost tracking.

### Try the agent

With Docker Compose running, start both services from the repository root. This example exercises the staff queue without an API key.

```sh
export STAFF_KEY="$(openssl rand -hex 32)"
docker compose -f compose.yaml -f support/compose.yaml up --build -d
# Once the initial documentation import finishes
curl -fsS http://127.0.0.1:8000/ask -H 'Content-Type: application/json' \
  -d '{"question":"Can a human review my booking?"}'
curl -fsS http://127.0.0.1:8000/tickets -H "X-Staff-Key: $STAFF_KEY"
```

For cited answers, export `ANTHROPIC_API_KEY` and `CLAUDE_MODEL` before starting the services. The [support guide](support/README.md) covers receipt verification, Langfuse configuration and live evaluation.

### What the score measures

**100/100 local checks passed** against a disposable PostgreSQL database with pgvector. The [evaluation workflow](.github/workflows/support.yml) runs on pushes and pull requests.

| Cases | Check |
| ---: | --- |
| 60 | Expected source and evidence term occur together in the top five passages |
| 20 | Human requests and unsupported questions reach the review queue |
| 10 | Valid credentials return the seeded seat and total |
| 10 | Incorrect tokens withhold the receipt and trigger review |

The local score measures retrieval and routing. [Live evaluation](support/evaluate.py) separately checks Claude answers and citations against expected sources and keywords. No live model score is reported here.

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

Redis and PostgreSQL store only the SHA-256 digest. If Redis loses its key, the SQL hold still protects the buyer. If Redis keeps a stale key, buyers may have to wait for its TTL. PostgreSQL checks expiry using its own clock.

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
