# Knowledge plane

A local store of what a Bot knows, a read-only copy of it per Bot, and a queue of
contributions a person approves. One machine, no network required. The HTTP surface
exists from the first commit so that a remote plane, or another agent, can slot in
behind the same protocol later.

## On disk

```
<home>/knowledge/
  store.sqlite              cards, chunks, claims, drafts        (source of truth)
  token                     bearer token for the HTTP API        (created on first run)
  bots/<botId>/index.sqlite that Bot's materialized copy          (rebuildable)
```

`store.sqlite` is the only thing that must be backed up. A Bot's `index.sqlite` is a
function of its claims — deleting it costs a sync, nothing else.

## Data model

| Thing | Is |
|---|---|
| **card** | one piece of knowledge: a document, a note, a lesson. Content-addressed: same content, same id, no duplicate |
| **chunk** | a card split for retrieval (~1,200 chars, 200 overlap), one FTS row |
| **claim** | what a Bot is allowed to know: `{cardIds?, kinds?, tags?, query?, limit?}` |
| **doc** | a chunk inside a Bot's copy, carrying the claim it came from |
| **draft** | a Bot's proposal. Only a person publishes it, and publishing makes a card |

Claims do not copy anything by themselves. `POST /v1/bots/:bot/sync` rebuilds the copy
from all of that Bot's claims — a full rebuild on purpose, because the copy is small and
a rebuild cannot drift the way an incremental apply can.

## Running it

```bash
node src/host/knowledge/server.js --home /path/to/ds-bot-home --port 7861
# knowledge plane on http://127.0.0.1:7861
# token: <hex>
```

Loopback only, bearer token in `Authorization`. Mount the same routes elsewhere with
`handleRequest(kb, {method, path, query, body, token, expectedToken})` — it opens no
socket, so DS Bot's own server can answer these paths without a second listener.

## Routes (`/v1`)

| Method | Path | Does |
|---|---|---|
| GET | `/health` | counts, schema version |
| GET | `/openapi.json` | machine-readable description, for an agent to read first |
| GET | `/cards?q=&kind=&limit=` | search (or list when `q` is empty) |
| POST | `/cards` | create or update `{title, kind, text, source, tags}` |
| GET | `/cards/:id` | one card |
| DELETE | `/cards/:id` | tombstone: stops matching, stops being copied, row kept |
| GET | `/claims?bot=` | claims |
| POST | `/claims` | `{botId, label?, mode?, scope}` |
| DELETE | `/claims/:id` | drop a claim |
| GET | `/bots/:bot` | copy size and claim count |
| POST | `/bots/:bot/sync` | rebuild the copy |
| POST | `/bots/:bot/search` | `{q, budget?}` → `{picked, chars, dropped, block}` |
| GET | `/drafts?status=pending` | what waits for a person |
| POST | `/drafts` | a Bot proposes `{botId?, title?, text, source?}` |
| POST | `/drafts/:id/approve` | publish as a card |
| POST | `/drafts/:id/reject` | decline |

```bash
T=$(cat <home>/knowledge/token)
curl -s -H "authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"title":"Refunds","text":"Refunds are issued within three days."}' \
  http://127.0.0.1:7861/v1/cards
curl -s -H "authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"botId":"ada","scope":{"kinds":["doc"]}}' http://127.0.0.1:7861/v1/claims
curl -s -X POST -H "authorization: Bearer $T" http://127.0.0.1:7861/v1/bots/ada/sync
curl -s -H "authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"q":"退款要几天","budget":800}' http://127.0.0.1:7861/v1/bots/ada/search
```

## Why two indexes

FTS5's `trigram` tokenizer matches a run of three characters or more. A
two-character Chinese word — the most common kind — matches nothing, which is why
`memory-search.js` does its own BM25 instead of using FTS5 at all.

Here the work happens once, on write: every CJK run is stored as its characters
*and* its adjacent bigrams (`项目` → `项 目 项目`), indexed with `unicode61`. A
two-character question becomes an AND of tokens and matches properly. Longer runs and
ASCII go to `trigram`. Anything shorter falls back to `LIKE`. ASCII text stores no
bigram form, so English documents are not indexed twice.

## Budget, not truncation

`/bots/:bot/search` fills a character budget best-first, at most two chunks per card,
and reports how many hits it left out. A prompt block never silently loses its tail:
the block ends with `(+N more not shown)`.

## Not here yet

- **Wiring into a Bot's prompt.** The store is standalone; nothing is injected into a
  conversation until the memory seam lands (see `docs/plans/2026-12-09-knowledge-plane.md`).
- **MCP wrapper.** Every route maps 1:1 to a tool; the OpenAPI document is the input to
  that translation. No MCP dependency is taken yet.
- **Vectors.** Deliberately absent. A `vector BLOB` column would be the only migration.
- **Incremental sync.** Full rebuild is correct but O(cards); fine at tens of thousands,
  revisit at millions.
- **`node:sqlite` is experimental** on Node 22 and prints a warning. It is the same
  module `chat-index.js` already uses, so this adds no new dependency or risk class.
