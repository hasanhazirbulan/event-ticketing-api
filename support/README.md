# One Seat support agent

The FastAPI service reads the existing ticketing database and keeps its own
pgvector index and human review queue. LangGraph routes explicit requests for
staff, receipt lookups and documentation questions separately.

## Start locally

From the repository root, export ANTHROPIC_API_KEY and CLAUDE_MODEL with an
enabled Claude model ID. Export LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and
LANGFUSE_BASE_URL for your project. Keep credentials out of version control.

```sh
export STAFF_KEY="$(openssl rand -hex 32)"
docker compose -f compose.yaml -f support/compose.yaml up --build -d
curl http://127.0.0.1:8000/ask -H 'Content-Type: application/json' \
  -d '{"question":"What happens if Redis loses its seat hold key?"}'
```

Use docker-compose if installed as a standalone executable. Initial startup
downloads the official Redis command pages. See http://127.0.0.1:8000/docs
for the API. Missing Claude credentials cause documentation questions to
go to the queue. Order verification runs locally without Claude.

After a [booking](../README.md#try-a-booking), supply the checkout receipt
UUID and original hold token in separate fields. Keep the token private.

```json
{"question":"Show my receipt","order_id":"<order UUID>","hold_token":"<original token>"}
```

Only a matching SHA-256 digest and order ID return a receipt. This endpoint
only looks up purchases. It cannot cancel orders or issue refunds.

## Staff workflow

```sh
curl -H "X-Staff-Key: $STAFF_KEY" http://127.0.0.1:8000/tickets
curl -X POST -H "X-Staff-Key: $STAFF_KEY" "http://127.0.0.1:8000/tickets/$ticket_id/resolve"
```

Staff can read the oldest 100 open requests and resolve them by UUID.
The queue stores question text and reason. Customers receive a reference ID.
There is no outbound notification or two-way chat. For deployment, add a
customer identity and reply channel, rate limits, TLS, retention controls and
a read-only order database role. The Compose credentials are local demo defaults.

## Evidence and monitoring

The index combines the repository guide with [Redis command documentation](https://redis.io/docs/latest/commands/)
for SET, GET, TTL, PTTL, EXPIRE and DEL. Rebuild the image for updated guide
content. Remove cached markdown from support/cache to refresh Redis pages
on the next local run. Index replacement is transactional.

Retrieval uses 2,048-dimensional hashed word counts and pgvector cosine
similarity with a lexical overlap check. This favors command names and exact
technical terms. Synonyms may be missed. A score below 0.065, Claude confidence
below 0.8, invalid quote or model error triggers human review. Exact quote
matching checks provenance, but cannot prove the answer follows from the quote.

Langfuse records elapsed time on support-answer and token usage on the nested
claude generation. Configure pricing in Langfuse for the exact CLAUDE_MODEL
ID if it lacks a built-in price. Verify the generation cost and parent latency
with a successful documentation request. Order and direct handoff paths use
no model tokens. Trace payloads omit prompts and receipts. Questions and
retrieved passages go to Claude for generation, so keep secrets out of prose.

## Evaluate

Use Python 3.12 as a non-root user. The runner creates disposable PostgreSQL
with pgvector and seeds a real checkout using the repository SQL.

```sh
cd support
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m pytest -q
python evaluate.py
python evaluate.py --live
```

Every push and pull request runs 60 top-five passage checks, 10 human requests,
10 unsupported questions, 10 verified orders and 10 wrong-token attempts.
The local gate requires 100/100. Retrieval checks require the expected URL
fragment and evidence term in the same passage. Live mode incurs Claude costs,
checks returned citations and keywords instead of retrieval alone, and requires
90/100. Set the CLAUDE_MODEL repository variable and ANTHROPIC_API_KEY secret
to enable live scoring on main pushes. Scores are regression signals, not a
human assessment of factual accuracy.
