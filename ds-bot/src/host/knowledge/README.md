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

## Embeddings

Optional, and off by default. Vectors re-rank the lexical result; they never replace it.

```bash
npm install @huggingface/transformers      # optionalDependency: npm install already brings it
npm run embed:check                        # load the model, prove it ranks a real question right
node src/host/knowledge/server.js --home <dir> --embed onnx-community/embeddinggemma-2-ONNX
curl -s -X POST -H "authorization: Bearer $T" -d '{}' http://127.0.0.1:7861/v1/embed/pending
```

`npm run embed:check` prints the dimensions and timings on your machine, and fails if the
model does not rank the right passage first for a question that shares no words with it.
It exits 2 when the dependency is missing and 1 when the model answered wrongly — so it is
safe to put in a pre-flight check.

The default loader is the plain one from the model card:

```js
const pipe = await pipeline('feature-extraction', 'onnx-community/embeddinggemma-2-ONNX')
```

That loads every encoder (740M). `--text-only` switches to `AutoModel` with the vision and
audio configs dropped (271M), which needs more of the card's plumbing but less memory.

| Model | Loader | Dim (MRL) | Parameters | Source of the timings |
|---|---|---|---|---|
| `onnx-community/embeddinggemma-2-ONNX` | `pipe` (default) / `onnx` (`--text-only`) | 768 → 512/256/128 | 740M, or 271M text-only | **not measured** — see below |
| `onnx-community/embeddinggemma-300m-ONNX` | `gemma` | 768 → 512/256/128 | 300M | publisher: 110–450 ms/query, 750 MB – 1.5 GB peak |
| `Xenova/multilingual-e5-small` | `pipe` | 384 | 118M | publisher: 10–25 ms/query |

`google/embeddinggemma-2` is a real model (multimodal, 768-d, 8K context, Apache-2.0); this
plane holds text only, so the `onnx` loader drops `vision_config` and `audio_config` and
loads **271M of the 740M**. `Synaptics/Google-EmbeddingGemma-2` is *not* that model usable
here: its files are `.vmfb` graphs for Synaptics Astra SL2610 NPUs (2.3 GB int8, 1.1 GB q4),
which no Node runtime can execute.

### Three details that decide retrieval quality

**Task prefixes are part of the model.** A question is embedded as
`task: search result | query: …` and a stored chunk as `title: {title} | text: {content}`.
Omitting them still returns vectors, just worse ones. `inputOf()` applies them per model.

**MRL truncation is free storage.** Keeping the leading 256 of 768 dimensions and
renormalising keeps almost all the text quality at a third of the bytes — 61 MB of vectors
becomes about 20 MB at 20,000 chunks. Pass `dim` to `serve({embedding: {model, dim: 256}})`.

**One model per store.** Vectors from two models are not comparable, so a run with a
different model is refused (409) unless `reembed: true`, which clears and re-embeds. That
is a guard against "retrieval feels wrong" with no error anywhere.

### What it costs here, measured

With 768-dimensional random vectors, which prices the storage and the scan but not the
model:

| Chunks | Store | Bot copy | Hybrid query P50 |
|---|---|---|---|
| 10,000 | 50 MB | 42 MB | 39 ms |
| 20,000 | 100 MB | 84 MB | 84 ms |

Vectors roughly double the copy on disk (~3 KB per chunk at 768-d; ~1 KB at 256-d). The
scan is linear, so the copy is held as one flat matrix and rebuilt only when its row count
changes: before that cache the same 10,000-chunk query took **135 ms**.

### Why it is not the default

EmbeddingGemma 2 is 740M parameters in total and its predecessor measured 110–450 ms per
query on CPU. Indexing 20,000 chunks is a job of minutes either way. So the plane starts
lexical, `POST /v1/bots/:bot/search` returns `mode: "lexical"` or `"hybrid"`, and a Bot
gets vectors when someone asked for them — per Bot, not globally. `Xenova/multilingual-e5-small`
is there for anyone who wants semantic search on by default at a tenth of the cost.

## Not here yet

- **Wiring into a Bot's prompt.** The store is standalone; nothing is injected into a
  conversation until the memory seam lands (see `docs/plans/2026-12-09-knowledge-plane.md`).
- **MCP wrapper.** Every route maps 1:1 to a tool; the OpenAPI document is the input to
  that translation. No MCP dependency is taken yet.
- **A vector index.** The scan is linear, which is fine at 20,000 chunks and not at
  500,000. `sqlite-vec`, or an ANN structure, replaces the scan — not the query.
- **Incremental sync.** Full rebuild is correct but O(cards); fine at tens of thousands,
  revisit at millions.
- **`node:sqlite` is experimental** on Node 22 and prints a warning. It is the same
  module `chat-index.js` already uses, so this adds no new dependency or risk class.
