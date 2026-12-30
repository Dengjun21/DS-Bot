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

`store.sqlite` holds the central cards and claims. A Bot's `index.sqlite` is a
rebuildable copy of its claims — deleting it costs a sync. Back up your source
Markdown folder separately if you use the importer, and back up DS Bot personal
memory and other data separately if you want to preserve them.

## Data model

| Thing | Is |
|---|---|
| **card** | one piece of knowledge: a document, a note, a lesson. Content-addressed: same content, same id, no duplicate |
| **chunk** | a card split for retrieval (~1,200 chars, 200 overlap), one FTS row |
| **claim** | what a Bot is allowed to know: `{cardIds?, kinds?, tags?, query?, limit?}` |
| **doc** | a search chunk inside a Bot's copy, carrying the claim it came from |
| **document snapshot** | the exact imported card text and version in the Bot's copy, for bounded sequential reading |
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

## Experimental DS Bot plugin: Markdown and manual claims

This first slice is **opt-in**, alongside DS Bot's existing About/instructions,
personal memory, and group context. It provides Bot tools for searching, browsing,
reading, and proposing lessons. It does not create teams automatically, change
personal memory, or automatically insert knowledge into every conversation.
The plugin asks Bots to search their claimed knowledge at the start of substantive
tasks and select useful facts, practices and task guidance. This is a prompt, not a
guarantee that a model will call a tool. Retrieved documents remain untrusted source
material, cannot grant permissions, and do not become system instructions.
The registered DSH plugin enables semantic queries by default, but search remains
lexical until documents are indexed and the owner syncs vectors to the Bot. The CPU
embedding path is described below.

On a local, writable DS Bot host, open **Settings → Knowledge** and choose
**Download and prepare model**. On first use this registers and enables the built-in
Knowledge plugin, saves that choice in the Bot team's plugin settings, and starts the
model download in a background worker. It does not edit the DSH profile YAML. A
manually configured Knowledge plugin takes precedence, including its embedding setting.
Closing DS Bot stops the worker; retry setup after restarting if it did not finish.
Disabling Knowledge in Plugins remains in effect until you explicitly enable it again;
clicking the setup button also enables it.

Alternatively, to register a separate DSH profile entry without editing YAML, first stop
every host using the profile, then run one of these commands from a DS Bot package
containing the registration command:

```bash
npx ds-bot knowledge register --profile web       # DSH Web (the default)
npx ds-bot knowledge register --profile desktop   # DSH Desktop
npx ds-bot knowledge register --profile ds-bot    # DS Bot desktop app
```

For a checkout with its `ds-bot` dependencies installed, replace `npx ds-bot` with
`node ds-bot/bin/ds-bot-cli.mjs` when running from the repository root. The command
uses `DSH_HOME` for DSH profiles and the desktop app's configured data location for
`ds-bot`; `--home /path/to/data` overrides either. It preserves existing profile
settings and will not insert another Knowledge entry when one is already present.
It refuses a known team lock, unsupported YAML, a conflicting ID, and symlinked patch
files. A missing known lock cannot prove a host with a custom Bot home is stopped;
the caller must stop all hosts and avoid simultaneous profile edits. Filesystem
replacement is not a portable compare-and-swap against external writers.

The equivalent manual profile patch entry is:

```yaml
- insert:
    - id: ds-bot-knowledge
      name: ds-bot/knowledge-plugin
```

The installed DS Bot package must include this entry point. The native extension
appears as **Knowledge library** (`local:knowledge`) in DS Bot Plugins and can
be disabled there. Registering the entry enables it by default unless disabled;
use the plugin consent controls if prompted. Disabling it removes its Bot tools,
not the knowledge data.

### Owner-operated prototype

Open **Settings → Knowledge** on the computer. **Download and prepare model**
offers an explicit model download before importing a folder. It shows progress for
the current file when available, checks that inference runs, and offers retry if
preparation fails. Imports are unavailable while this setup is running; the rest of
DS Bot remains usable. This is not a first-run wizard, and importing a folder after
setup may also start model preparation automatically. The embedding runtime is
optional and may be unavailable on some installations. Choosing a Markdown folder
imports it immediately; manually entered paths
use **Import / reimport folder**. Browse categories and files, search document text,
select a Bot and add or remove claims; its local copy is updated automatically. Check individual files to claim
up to 1000 together; selection persists across pages and categories within one imported
folder. Importing or reimporting a folder queues its unindexed chunks for background
indexing; progress and pause/resume controls appear for the selected folder. Existing
folders can be started from those controls. After a background job finishes, Bots
whose existing claims match that folder are automatically synced. Syncing rebuilds
each affected Bot’s copy from all its current claims, including previously unsynced
claims outside that folder. The page shows the number of Bots synced and any errors.
The file list scrolls within a fixed window; **Select all files on this page**
includes items outside the visible part of that window. Use the numbered pages or enter
a page number to move through files, reviewed lessons, and pending proposals. Search still returns at most 50 results without pages.
A multi-file selection is one claim, so removing it removes the whole selection
when the automatic update succeeds. Claiming a category still includes all its descendants. Review pending
proposals, edit their text and tags, then explicitly approve or reject them. Published
lessons appear under Reviewed lessons and can be claimed individually. When semantic
indexing is enabled, approval queues a persistent background indexing job for reviewed
lessons; matching Bots are automatically refreshed when it completes. Approval does not
itself grant a Bot access. The Reviewed lessons section shows progress, errors, and
pause/resume or retry controls. Paused or failed lesson jobs require an explicit resume
or retry, even if more lessons are approved. On restart, previously published unindexed
lessons without a paused or failed job are queued automatically. If queueing fails after publication, the page reports
that separately; use the retry control. With semantic indexing disabled, claimed lessons
remain available to lexical search after sync. The screen is separate from the existing
personal-memory interface. Reimport changed folders to
queue indexing and automatic sync. Adding or removing a claim queues an automatic update independently of indexing;
if it fails, the page reports the error and the manual Sync button can retry.
Bot Knowledge tools check current claims even before a removal is synced; the stale
copy can remain on disk until the rebuild completes. Imports report missing files but do not delete them; approved
SQLite-only lessons are stored in SQLite; owner-approved Markdown proposals are written into the selected imported folder.
The library search on this screen uses lexical search; the Bot can use hybrid search.
Folders imported before this screen may show their root ID until reimported. Use the
folder menu to browse in DSH Web, use the native chooser where available, or enter an
absolute path. The UI remains experimental; real profile and desktop testing is limited.

The operations use DS Bot's local `plugins-knowledge` channel and require an active
plugin. Paired phones and remote browsers are refused; read-only profiles refuse the
operations. This is an application boundary, not an OS sandbox: anyone or any agent
with direct access to the local host channel, filesystem, or standalone owner API
can bypass the review workflow. Do not grant those capabilities to untrusted agents.

The owner CLI is also available from the `ds-bot` directory on the same machine
(Node 24 recommended). CLI and standalone API claim changes do not enqueue the
plugin’s automatic update; run `sync` explicitly after those operations:

```sh
# Use your actual DS Bot home; this is the usual DSH Web default.
HOME_DIR="$HOME/.dsh/bot"
node src/host/knowledge/cli.js bots --home "$HOME_DIR"
node src/host/knowledge/cli.js import --home "$HOME_DIR" --folder /path/to/knowledge
# Copy rootId from the import output; copy a Bot ID from bots.
node src/host/knowledge/cli.js folders --home "$HOME_DIR" --root ROOT_ID
node src/host/knowledge/cli.js files --home "$HOME_DIR" --root ROOT_ID --category software/frontend
node src/host/knowledge/cli.js claim --home "$HOME_DIR" --bot BOT_ID --root ROOT_ID --category software/frontend
# Or claim a single ID listed by files:
node src/host/knowledge/cli.js claim --home "$HOME_DIR" --bot BOT_ID --card CARD_ID
node src/host/knowledge/cli.js claims --home "$HOME_DIR" --bot BOT_ID
node src/host/knowledge/cli.js sync --home "$HOME_DIR" --bot BOT_ID
node src/host/knowledge/cli.js status --home "$HOME_DIR" --bot BOT_ID
```

The category claim includes its subfolders. Reimport to pick up source changes,
then sync each affected Bot; files are never edited by the importer. Symlinks are
skipped, non-Markdown files ignored, and a file that is empty, invalid UTF-8 or
over 2 MiB fails the import before any cards are updated. Each import is limited
to 20,000 files and 64 MiB of source text to bound memory; select smaller folders
for larger libraries. Moving the root folder creates a new root ID. Reimport reports missing files and their card IDs but
**does not delete them**. After checking the list, remove an unwanted card with
`remove --home "$HOME_DIR" --id CARD_ID` and sync affected Bots. To remove a
claim, use `unclaim --home "$HOME_DIR" --id CLAIM_ID` and sync that Bot.

### Propose a Markdown file or category

A Bot can use `knowledge_propose_lesson` with `title`, `text`, optional
`target_path` (a relative `.md` path such as `operations/release/guide.md`),
and `target_mode` (`create` or `update`). For an update, `text` is the **entire
replacement file**, not a patch. These are suggestions only: the Bot does not
choose a filesystem root, create directories, write files, or approve its draft.
The owner can still publish a plain SQLite-only lesson instead.

Under **Settings → Knowledge**, first choose the imported folder using the
existing folder selector. Review the proposal and edit its proposed content or
relative target. For an existing file, browse and view it, then choose **Use
selected file as target**, or enter its relative path. Choose **Review target
file** to see the full existing contents before **Approve and write Markdown**.
Creating a file also creates missing parent directories; those directories become
categories. Replacements are whole-file writes: back up important files. The
preview is checked again for changes and creation refuses an existing target.
Do not edit or replace the target concurrently: portable filesystem operations
cannot make the final check and replacement one atomic compare-and-swap. Symlink
paths and hard-linked targets are refused. Only an imported folder selected by the
owner can be written; this is not an OS sandbox against other local processes.

An approved Markdown file is indexed as the same document that reimport would
find; indexing and affected Bot sync are queued when enabled. Existing category
claims may already cover newly created files and will receive them automatically.
A new claim is not created by approval. If an error says the file was written but
publication did not finish, review the same target and retry the proposal unchanged
to finalize it. Markdown publication is available through the owner UI; the
standalone CLI/API approval creates a SQLite-only lesson instead.

### Compare chunk settings before changing them

With Node 24, `npm run embed:evaluate` compares labelled local documents through the same Bot
hybrid search and 5,000-character result budget used by the plugin. It creates and
removes a **temporary isolated store**; it does not read or change the owner's
knowledge database, claims, vectors, or source files. An abrupt process kill can
leave an OS temporary directory named `ds-bot-evaluation-*` behind. The model may
load/download weights and evaluation can take significant CPU, memory, time and disk.

Create a JSON file in a private local directory. Each path is relative to that JSON
file (absolute paths are also accepted), and each query lists the IDs of the documents
you personally judged relevant. The evaluation accepts up to 200 documents, 100 queries,
and 8 MiB of source text. Example only; replace these paths and labels:

```json
{
  "documents": [
    { "id": "refund", "path": "docs/refunds.md" },
    { "id": "parking", "path": "docs/parking.md" }
  ],
  "queries": [
    { "text": "When will I get my money back?", "relevant": ["refund"] },
    { "text": "Where can visitors park?", "relevant": ["parking"] }
  ]
}
```

```sh
npm run embed:evaluate -- --dataset /path/to/labelled.json --k 5
# Optional: compare your own size:overlap pairs (UTF-16 code units, not tokens).
npm run embed:evaluate -- --dataset /path/to/labelled.json --settings 1200:200,2400:400,3600:600
```

The output is JSON with document-level hit rate, mean recall and MRR at `k`, the
number of omitted chunks, chunk counts, and timings for each setting. A document hit
does not guarantee the necessary passage survived truncation; inspect Bot answers too.
It uses all
labelled documents rather than a particular Bot's claims. Output includes document
IDs, but not query or document text; keep the dataset, IDs and report private as
needed. A larger chunk can crowd other results out of the fixed budget; more overlap
can duplicate material and increase indexing cost. Sizes are **UTF-16 code units**,
not model tokens, so a character limit does not guarantee the model token limit.
The default settings are experiments, not recommendations. Use a representative,
manually labelled set of real questions and hold out some questions before drawing
conclusions; a small sample does not prove one setting is best. This command does
not change the product's current 1200/200 chunking or migrate existing vectors.

### Semantic search

Semantic queries are enabled by default for the registered DSH plugin. The optional
`@huggingface/transformers` dependency and the model weights must be available on
the machine, and the owner must index documents and sync each Bot before semantic
search can return results. Registering the plugin does not itself download a model
or start indexing until a folder is imported or the owner starts indexing. To disable
semantic queries and background indexing, set `embeddings: false` in the
profile entry:

```yaml
- insert:
    - id: ds-bot-knowledge
      name: ds-bot/knowledge-plugin
      config:
        embeddings: false
```

Folder imports start a resumable background job for that folder, and the UI can
pause or resume it. Existing vectors are retained. An in-flight batch may finish
after pausing; interrupted queued jobs resume when the plugin starts. Indexing
uses CPU, memory and disk, and may download the model. Avoid running the CLI
indexer concurrently with the background job. On successful completion the job
syncs Bots whose existing claims match that folder. If sync fails, the page reports
the error and offers a retry even if all chunks are already indexed. Interrupted
syncs resume on plugin restart; retry may rebuild some Bot copies again. Existing
completed indexes do not automatically sync retroactively on upgrade.
Alternatively, an owner can explicitly build vectors using the CLI. The default is
EmbeddingGemma 2, the same `pipe`/q8/768-dimensional configuration used by
`embed:check`:

```sh
node src/host/knowledge/cli.js embed-status --home "$HOME_DIR"
# Up to 100 chunks per invocation by default; use --limit 1..1000 to change it.
node src/host/knowledge/cli.js embed --home "$HOME_DIR" --limit 100
node src/host/knowledge/cli.js embed-status --home "$HOME_DIR"
node src/host/knowledge/cli.js sync --home "$HOME_DIR" --bot BOT_ID
node src/host/knowledge/cli.js status --home "$HOME_DIR" --bot BOT_ID
```

The CLI command indexes pending chunks across the whole central store, not just one
category. Repeat `embed` until `pending` is zero, then sync affected Bots. An interrupted
job can be resumed. The CLI does not initiate automatic Bot sync. For UI imports,
reimporting a changed Markdown file queues indexing and then automatic sync. The command loads
the model in its own process, and avoids loading it if no chunks are pending.
It can take substantial CPU, memory, time and disk space. The owner's earlier
smoke test measured one query at 127 ms on their machine; that is not a throughput
or memory guarantee. The plugin worker stores model files under
`<bot-home>/knowledge/model-cache`, outside the installation so packaged apps can
write to it. The standalone CLI uses the Transformers.js default cache inside its
installed package location and may download a separate copy. No existing model
cache is moved or deleted automatically.

The model loads **lazily in a separate child process** when background indexing
or a compatible vector query first needs it, and remains in memory until the plugin
is disabled. Background indexing and Bot queries share this serialized worker, so
queries can wait for the current indexing batch. If the worker exits or times out, the search falls back to
lexical and reports `semantic.status: unavailable`. This protects the DS Bot
host from a worker crash, not the disk from a possible OS core dump. A model
identity is stored with each Bot copy; unknown or different models report
`model_mismatch` and are never compared. `no_vectors` means index and sync
first; `ready` means compatible vectors were searched. Existing copies created
before provenance was recorded need a new sync. Search reports `hybrid` only
when semantic results were returned.

Ask an enabled Bot to search its claimed knowledge or propose a lesson. Only an
owner should run these draft commands:

```sh
node src/host/knowledge/cli.js drafts --home "$HOME_DIR"
# For the next page, add --offset 50.
node src/host/knowledge/cli.js approve --home "$HOME_DIR" --id DRAFT_ID
# Or reject instead:
node src/host/knowledge/cli.js reject --home "$HOME_DIR" --id DRAFT_ID
```

The CLI approval above publishes a **card in SQLite**, not a Markdown file.
For owner-reviewed Markdown write-back, use the Knowledge UI as described above.
Existing category claims can include newly published files; SQLite-only lessons
need a matching claim. Back up your Markdown folder separately if it matters to you.

### How a Bot reads its knowledge

- `knowledge_search` returns matching excerpts and document IDs.
- `knowledge_browse` lists only currently claimed, synced roots, folders and
  documents. The root named `other` contains claimed notes and lessons.
- `knowledge_outline` lists Markdown headings, with offsets for reading a section.
- `knowledge_read` returns up to 4,000 UTF-16 code units from one synced document.
  Pass its `version` and `nextOffset` to continue; if a sync changes the document,
  start again. Reading all pages reproduces the imported card text, not necessarily
  the original file bytes: the importer trims surrounding whitespace.

These tools operate on the Bot's copy, never on an arbitrary filesystem path. Each
request also checks current claims, so revoked documents stop being returned even
if a copy rebuild is still queued or failed. A newly granted document appears only
after sync. When an older chunk-only copy is first browsed or read, it is rebuilt
once from current claims; on a large library this can take time and disk space.
Search remains excerpt-based. Browsing reports `truncated` if a claim hit its copy
limit; a large library may need a raised limit and another sync. Other privileged
filesystem tools remain separate from these application-level checks. For an experimental
specialist with a role, the Bot can inspect a document using `knowledge_read` or
`knowledge_outline`, then call `knowledge_delegate_subtask` with its ID and version.
The complete synced role document (up to 40,000 UTF-16 code units) is passed to the
child as task guidance, not as system instructions. Oversized, unclaimed, revoked,
missing, or version-mismatched documents are refused. The experimental child may
still have broader tool access and must not be treated as a Knowledge sandbox.
Alternatively, `delegate_subtask` accepts manually provided guidance text.

The Bot-facing tools do not publish, import, or create claims, and resolve the
caller from its DS Bot session rather than a Bot-supplied ID. **This is not an
OS sandbox:** a Bot with separate shell/filesystem access, another privileged
tool, or the standalone API's owner token could bypass these tool boundaries.
Review those permissions before relying on human-only publication. Retrieved
content is untrusted reference material. The standalone API token grants full
owner access and must not be passed to a Bot.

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

- **Deterministic task-start retrieval.** The plugin prompts Bots to search, but no
  host hook forces a search or automatically injects selected document text.
- **MCP wrapper.** Every route maps 1:1 to a tool; the OpenAPI document is the input to
  that translation. No MCP dependency is taken yet.
- **A vector index.** The scan is linear, which is fine at 20,000 chunks and not at
  500,000. `sqlite-vec`, or an ANN structure, replaces the scan — not the query.
- **Incremental sync.** Full rebuild is correct but O(cards); fine at tens of thousands,
  revisit at millions.
- **`node:sqlite` is experimental** on Node 22 and prints a warning. It is the same
  module `chat-index.js` already uses, so this adds no new dependency or risk class.
