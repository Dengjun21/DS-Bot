// The knowledge plane: dedupe, the two tokenizers, claims and copies, drafts,
// and the HTTP surface an outside agent will use.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleRequest, openApiDocument } from '../src/host/knowledge/api.js'
import { serve } from '../src/host/knowledge/server.js'
import {
  approveDraft,
  botSearch,
  botStats,
  cardIdFor,
  deleteCard,
  embedPending,
  embedStats,
  getCard,
  listCards,
  listClaims,
  listDrafts,
  openKnowledge,
  putCard,
  putClaim,
  putDraft,
  rejectDraft,
  stats,
  syncBot,
} from '../src/host/knowledge/store.js'
import {
  MODELS,
  createProvider,
  fuseRRF,
  inputOf,
  prefixOf,
  resolveSpec,
  truncateVector,
} from '../src/host/knowledge/embed.js'
import { bigramQuery, chunksOf, cjkTokens, phrasesOf } from '../src/host/knowledge/text.js'


// A stand-in embedding model: words map through a synonym table, so "money"
// lands on the same dimension as "refund". It proves the wiring — the real
// model is a setting, not a code change.
const SYNONYMS = { money: 'refund', cash: 'refund', refund: 'refund', refunds: 'refund', parcel: 'shipping', delivery: 'shipping', shipping: 'shipping' }
function fakeVector(text, dim = 16) {
  const vector = new Float32Array(dim)
  for (const word of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue
    const key = SYNONYMS[word] ?? word
    let hash = 0
    for (const ch of key) hash = (hash * 31 + ch.codePointAt(0)) >>> 0
    vector[hash % dim] += 1
  }
  const norm = Math.hypot(...vector)
  return norm === 0 ? vector : vector.map(value => value / norm)
}
const fakeProvider = {
  name: 'fake:test',
  dim: 16,
  async embed(texts) { return texts.map(text => fakeVector(text)) },
}

async function plane(t) {
  const home = mkdtempSync(join(tmpdir(), 'kb-'))
  const kb = await openKnowledge(home)
  t.after(() => {
    try { kb.close() } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true })
  })
  return { kb, home }
}

test('bigrams: a two-character Chinese word becomes matchable tokens', () => {
  assert.equal(cjkTokens('abc'), '')
  const tokens = cjkTokens('项目').split(' ')
  assert.deepEqual(tokens.filter(Boolean), ['项', '目', '项目'])
  assert.match(bigramQuery('项目'), /"项目"/)
  assert.deepEqual(phrasesOf('Launch 项目 2026'), ['"项目"', '"launch"', '"2026"'])
})

test('chunking splits long text with overlap and keeps short text whole', () => {
  assert.deepEqual(chunksOf(''), [])
  assert.deepEqual(chunksOf('short'), ['short'])
  const long = Array.from({ length: 60 }, (_, i) => `paragraph ${i} ${'x'.repeat(40)}`).join('\n\n')
  const chunks = chunksOf(long, { size: 400, overlap: 100 })
  assert.ok(chunks.length > 3)
  assert.ok(chunks.every(chunk => chunk.length <= 400))
})

test('cards are content addressed, and identical content is a no-op', async (t) => {
  const { kb } = await plane(t)
  const first = putCard(kb.db, { title: 'A', text: 'same body' })
  const again = putCard(kb.db, { title: 'A', text: 'same body' })
  assert.equal(first.id, again.id)
  assert.equal(first.id, cardIdFor({ title: 'A', text: 'same body' }))
  assert.equal(again.version, 1)
  assert.equal(stats(kb).cards, 1)
})

test('editing a card bumps its version and replaces its chunks', async (t) => {
  const { kb } = await plane(t)
  const card = putCard(kb.db, { title: 'A', text: 'old body' })
  const edited = putCard(kb.db, { id: card.id, title: 'A', text: 'new body' })
  assert.equal(edited.version, 2)
  const chunks = kb.db.prepare('SELECT text FROM chunks WHERE card_id = ?').all(card.id)
  assert.deepEqual(chunks.map(row => row.text), ['new body'])
})

test('English search finds a card through the trigram index', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'Deploy', text: 'The staging deploy runs on fridays after lunch' })
  const answer = await handleRequest(kb, { method: 'GET', path: '/v1/cards', query: { q: 'staging deploy' } })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.cards.length, 1)
})

test('a two-character Chinese question finds the card', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: '周报', text: '本周项目进度落后于计划，需要加班追赶。' })
  const answer = await handleRequest(kb, { method: 'GET', path: '/v1/cards', query: { q: '项目' } })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.cards.length, 1)
  assert.equal(answer.body.query, '项目')
})

test('a three-character Chinese question finds the card through trigram', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: '周报', text: '本周项目进度落后于计划，需要加班追赶。' })
  const answer = await handleRequest(kb, { method: 'GET', path: '/v1/cards', query: { q: '项目进度' } })
  assert.equal(answer.body.cards.length, 1)
})

test('a claim copies only what it selects, and other bots see nothing', async (t) => {
  const { kb } = await plane(t)
  const handbook = putCard(kb.db, { title: 'Handbook', kind: 'doc', text: 'Refunds are issued within three days.' })
  const diary = putCard(kb.db, { title: 'Diary', kind: 'note', text: 'I felt good about the launch.' })
  putClaim(kb.db, { botId: 'ada', scope: { kinds: ['doc'] }, label: 'docs only' })
  const sync = syncBot(kb, 'ada')
  assert.equal(sync.cards, 1)
  const docs = kb.bot('ada').prepare('SELECT card_id FROM docs').all()
  assert.deepEqual(docs.map(row => row.card_id), [handbook.id])
  assert.ok(!docs.some(row => row.card_id === diary.id))
  assert.equal(botStats(kb, 'grace').docs, 0)
})

test('an empty claim covers everything — no silent stop at 500 cards', async (t) => {
  const { kb } = await plane(t)
  for (let i = 0; i < 600; i++) putCard(kb.db, { title: `Card ${i}`, text: `Entry number ${i} about refunds and shipping.` })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  const sync = syncBot(kb, 'ada')
  assert.equal(sync.cards, 600)
  assert.equal(sync.truncated, false)
  assert.equal(botStats(kb, 'ada').docs, 600)
})

test('a claim that hits its own limit says it was truncated', async (t) => {
  const { kb } = await plane(t)
  for (let i = 0; i < 5; i++) putCard(kb.db, { title: `Card ${i}`, text: `Entry number ${i}.` })
  putClaim(kb.db, { botId: 'ada', scope: { limit: 2 } })
  const sync = syncBot(kb, 'ada')
  assert.equal(sync.cards, 2)
  assert.equal(sync.truncated, true)
})

test('a claim can select by tag and by question', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'Refunds', text: 'Refunds are issued within three days.', tags: ['policy'] })
  putCard(kb.db, { title: 'Parking', text: 'Visitor parking is behind the building.', tags: ['facilities'] })
  putClaim(kb.db, { botId: 'ada', scope: { tags: ['policy'] } })
  putClaim(kb.db, { botId: 'grace', scope: { query: 'parking' } })
  assert.equal(syncBot(kb, 'ada').cards, 1)
  assert.equal(syncBot(kb, 'grace').cards, 1)
  const grace = kb.bot('grace').prepare('SELECT title FROM docs').all()
  assert.deepEqual(grace.map(row => row.title), ['Parking'])
})

test('syncing again drops what a claim no longer covers', async (t) => {
  const { kb } = await plane(t)
  const card = putCard(kb.db, { title: 'Refunds', text: 'Refunds are issued within three days.' })
  const claim = putClaim(kb.db, { botId: 'ada', scope: { cardIds: [card.id] } })
  assert.equal(syncBot(kb, 'ada').cards, 1)
  kb.db.prepare('DELETE FROM claims WHERE id = ?').run(claim.id)
  assert.equal(listClaims(kb.db, 'ada').length, 0)
  assert.equal(syncBot(kb, 'ada').cards, 0)
  assert.equal(botStats(kb, 'ada').docs, 0)
})

test('a deleted card stops matching and stops being copied', async (t) => {
  const { kb } = await plane(t)
  const card = putCard(kb.db, { title: 'Refunds', text: 'Refunds are issued within three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  syncBot(kb, 'ada')
  assert.equal(deleteCard(kb.db, card.id), true)
  const found = await handleRequest(kb, { method: 'GET', path: '/v1/cards', query: { q: 'refunds' } })
  assert.equal(found.body.cards.length, 0)
  assert.equal(syncBot(kb, 'ada').cards, 0)
  assert.equal(getCard(kb.db, card.id).deleted, true)
  assert.equal(listCards(kb.db).length, 0)
})

test('a bot search packs a budget and says what it left out', async (t) => {
  const { kb } = await plane(t)
  for (let i = 0; i < 5; i++) putCard(kb.db, { title: `Refund ${i}`, text: `Refund policy number ${i}. ${'detail '.repeat(60)}` })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  syncBot(kb, 'ada')
  const tight = await botSearch(kb, 'ada', { q: 'refund policy', budget: 400 })
  assert.ok(tight.chars <= 400)
  assert.ok(tight.picked.length >= 1)
  assert.ok(tight.dropped > 0)
  assert.match(tight.block, /not shown/)
  const roomy = await botSearch(kb, 'ada', { q: 'refund policy', budget: 8000 })
  assert.ok(roomy.picked.length > tight.picked.length)
})

test('drafts wait for a person, then become cards', async (t) => {
  const { kb } = await plane(t)
  const draft = putDraft(kb.db, { botId: 'ada', title: 'Lesson', text: 'A refund takes three days, not two.' })
  assert.equal(draft.status, 'pending')
  assert.equal(listDrafts(kb.db).length, 1)
  const published = approveDraft(kb.db, draft.id)
  assert.equal(published.draft.status, 'published')
  assert.equal(published.card.text, 'A refund takes three days, not two.')
  assert.equal(getCard(kb.db, published.card.id).title, 'Lesson')
  assert.equal(listDrafts(kb.db).length, 0)
  assert.throws(() => approveDraft(kb.db, draft.id), /published/)
})

test('a rejected draft stays rejected and makes no card', async (t) => {
  const { kb } = await plane(t)
  const draft = putDraft(kb.db, { text: 'Probably wrong.' })
  assert.equal(rejectDraft(kb.db, draft.id).status, 'rejected')
  assert.equal(stats(kb).cards, 0)
  assert.equal(listDrafts(kb.db, { status: 'rejected' }).length, 1)
})

test('the API answers 401 without the token and 404 for a stranger route', async (t) => {
  const { kb } = await plane(t)
  const refused = await handleRequest(kb, { method: 'GET', path: '/v1/health', token: 'nope', expectedToken: 'right' })
  assert.equal(refused.status, 401)
  const allowed = await handleRequest(kb, { method: 'GET', path: '/v1/health', token: 'right', expectedToken: 'right' })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.ok, true)
  const missing = await handleRequest(kb, { method: 'GET', path: '/v1/nothing' })
  assert.equal(missing.status, 404)
})

test('the API round-trips a card and a claim', async (t) => {
  const { kb } = await plane(t)
  const created = await handleRequest(kb, { method: 'POST', path: '/v1/cards', body: { title: 'Refunds', text: 'Refunds take three days.' } })
  assert.equal(created.status, 201)
  const id = created.body.card.id
  const read = await handleRequest(kb, { method: 'GET', path: `/v1/cards/${id}` })
  assert.equal(read.body.card.title, 'Refunds')
  const claim = await handleRequest(kb, { method: 'POST', path: '/v1/claims', body: { botId: 'ada', scope: { cardIds: [id] } } })
  assert.equal(claim.status, 201)
  assert.deepEqual(claim.body.cards, [id])
  const sync = await handleRequest(kb, { method: 'POST', path: '/v1/bots/ada/sync' })
  assert.equal(sync.body.cards, 1)
  const search = await handleRequest(kb, { method: 'POST', path: '/v1/bots/ada/search', body: { q: 'refund days' } })
  assert.equal(search.status, 200)
  assert.ok(search.body.picked.length >= 1)
})

test('a claim without a bot is refused, not silently stored', async (t) => {
  const { kb } = await plane(t)
  const answer = await handleRequest(kb, { method: 'POST', path: '/v1/claims', body: { scope: {} } })
  assert.equal(answer.status, 400)
  assert.match(answer.body.error, /botId/)
})

test('the openapi document describes every route the server answers', () => {
  const doc = openApiDocument()
  const paths = Object.keys(doc.paths)
  for (const path of ['/health', '/cards', '/claims', '/drafts', '/bots/{bot}/search']) assert.ok(paths.includes(path), path)
  assert.equal(doc.info.version, 'v1')
})

test('the standalone server answers over HTTP with a bearer token', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'kb-http-'))
  const started = await serve({ home, port: 0 })
  t.after(async () => {
    await started.close()
    rmSync(home, { recursive: true, force: true })
  })
  const post = await fetch(`${started.url}/v1/cards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${started.token}` },
    body: JSON.stringify({ title: 'Refunds', text: 'Refunds take three days.' }),
  })
  assert.equal(post.status, 201)
  const unauthorized = await fetch(`${started.url}/v1/health`)
  assert.equal(unauthorized.status, 401)
  const health = await fetch(`${started.url}/v1/health`, { headers: { authorization: `Bearer ${started.token}` } })
  assert.equal(health.status, 200)
  assert.equal((await health.json()).cards, 1)
})

test('vectors are stored, and a resume after interruption picks up the rest', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'A', text: 'Refunds take three days.' })
  putCard(kb.db, { title: 'B', text: 'Shipping takes one day.' })
  assert.ok(embedStats(kb.db).pending > 0)
  const first = await embedPending(kb.db, fakeProvider, { limit: 1 })
  assert.equal(first.embedded, 1)
  assert.ok(first.pending > 0)
  const rest = await embedPending(kb.db, fakeProvider)
  assert.equal(rest.pending, 0)
  assert.equal(embedStats(kb.db).model, 'fake:test')
})

test('a sync carries vectors into the copy', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'A', text: 'Refunds take three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  const vectors = kb.bot('ada').prepare('SELECT count(*) AS n FROM docs WHERE vector IS NOT NULL').get().n
  assert.equal(vectors, 1)
})

test('hybrid finds what wording alone misses, and lexical alone stays lexical', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'Refunds', text: 'Refunds are issued within three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  const question = 'how long until I get my money back'
  const lexical = await botSearch(kb, 'ada', { q: question })
  assert.equal(lexical.mode, 'lexical')
  assert.equal(lexical.picked.length, 0, 'no shared words, so no lexical hit')
  const hybrid = await botSearch(kb, 'ada', { q: question, provider: fakeProvider })
  assert.equal(hybrid.mode, 'hybrid')
  assert.equal(hybrid.picked.length, 1)
  assert.match(hybrid.block, /three days/)
})

test('rank fusion puts a result both rankings agree on first', () => {
  const fused = fuseRRF([[{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'c' }]])
  assert.deepEqual(fused.map(entry => entry.key), ['b', 'a', 'c'])
  assert.equal(fuseRRF([null, [{ id: 'x' }]]).length, 1)
})

test('the embed endpoints report the model, and refuse without a provider', async (t) => {
  const { kb } = await plane(t)
  const listing = await handleRequest(kb, { method: 'GET', path: '/v1/embed' })
  assert.equal(listing.status, 200)
  assert.equal(listing.body.default, 'onnx-community/embeddinggemma-2-ONNX')
  assert.equal(MODELS['onnx-community/embeddinggemma-2-ONNX'].dim, 768)
  assert.deepEqual(MODELS['onnx-community/embeddinggemma-2-ONNX'].mrl, [768, 512, 256, 128])
  const refused = await handleRequest(kb, { method: 'POST', path: '/v1/embed/pending', body: {} })
  assert.equal(refused.status, 501)
})

test('an unknown model is accepted as a feature-extraction checkpoint, but its size must be given', async () => {
  const spec = resolveSpec('someone/else-embedding')
  assert.equal(spec.loader, 'pipe')
  assert.equal(spec.dim, 0, 'inferred from the first vector')
  assert.throws(() => resolveSpec('someone/else-embedding', { loader: 'onnx' }), /pass its dimension/)
  const named = resolveSpec('someone/else-embedding', { dim: 384 })
  assert.equal(named.dim, 384)
})

test('the default model loads through the simple pipeline, text-only through AutoModel', () => {
  const plain = resolveSpec('onnx-community/embeddinggemma-2-ONNX')
  assert.equal(plain.loader, 'pipe', 'the documented one-liner is the default')
  assert.equal(plain.dim, 768)
  const textOnly = resolveSpec('onnx-community/embeddinggemma-2-ONNX', { textOnly: true })
  assert.equal(textOnly.loader, 'onnx', '271M instead of 740M')
  const truncated = resolveSpec('onnx-community/embeddinggemma-2-ONNX', { dim: 256 })
  assert.equal(truncated.dim, 256)
})

test('each model is formatted with its own prefixes', () => {
  assert.equal(prefixOf('query', { text: 'q' }, 'e5'), 'query: q')
  assert.equal(prefixOf('document', { text: 'd' }, 'e5'), 'passage: d')
  assert.match(prefixOf('document', { text: 'd', title: 'T' }, 'gemma2'), /^title: T \| text: d$/)
  assert.equal(prefixOf('query', { text: 'q' }, null), 'q')
})

test('a missing dependency is a 501 with an install line, not a crash', async (t) => {
  let installed = true
  try {
    await import('@huggingface/transformers')
  } catch {
    installed = false
  }
  if (installed) return t.skip('@huggingface/transformers is installed here')
  await assert.rejects(() => createProvider({ model: 'onnx-community/embeddinggemma-2-ONNX' }), (error) => {
    assert.equal(error.status, 501)
    assert.match(error.message, /npm install @huggingface\/transformers/)
    return true
  })
})

test('prefixes follow the model card, and only for models trained with them', () => {
  assert.equal(prefixOf('query', { text: 'northern lights' }), 'task: search result | query: northern lights')
  assert.equal(prefixOf('document', { text: 'charged particles', title: 'Aurora' }), 'title: Aurora | text: charged particles')
  assert.equal(prefixOf('document', { text: 'no title' }), 'title: none | text: no title')
  const prefixed = { format: prefixOf }
  const plain = { format: null }
  assert.match(inputOf(prefixed, 'query', 'q'), /^task: search result/)
  assert.equal(inputOf(plain, 'query', 'q'), 'q')
})

test('Matryoshka truncation shortens a vector and keeps it unit length', () => {
  const vector = Float32Array.from({ length: 768 }, (_, i) => Math.cos(i))
  const cut = truncateVector(vector, 256)
  assert.equal(cut.length, 256)
  const norm = Math.hypot(...cut)
  assert.ok(Math.abs(norm - 1) < 1e-6)
  assert.equal(truncateVector(vector, 768).length, 768)
})

test('a store refuses vectors from a second model unless asked to replace them', async (t) => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'A', text: 'Refunds take three days.' })
  await embedPending(kb.db, fakeProvider)
  const other = { ...fakeProvider, name: 'fake:other' }
  await assert.rejects(() => embedPending(kb.db, other), /holds vectors from fake:test/)
  const replaced = await embedPending(kb.db, other, { reembed: true })
  assert.equal(replaced.pending, 0)
  assert.equal(embedStats(kb.db).model, 'fake:other')
})

test('documents are embedded with their title, queries with the task prefix', async (t) => {
  const { kb } = await plane(t)
  const seen = []
  const spy = {
    name: 'fake:spy',
    dim: 16,
    format: prefixOf,
    async embed(texts) {
      seen.push(...texts)
      return texts.map(text => fakeVector(text))
    },
  }
  putCard(kb.db, { title: 'Refunds', text: 'Refunds take three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  await embedPending(kb.db, spy)
  syncBot(kb, 'ada')
  assert.ok(seen.some(text => text.startsWith('title: Refunds | text:')), 'documents carry their title')
  await botSearch(kb, 'ada', { q: 'refund time', provider: spy })
  assert.ok(seen.some(text => text.startsWith('task: search result | query: refund time')), 'queries carry the task prefix')
})

test('vector cache follows same-connection and external syncs even when the count stays the same', async t => {
  const { kb, home } = await plane(t)
  const a = putCard(kb.db, { title: 'Refunds', text: 'Refunds take three days.' })
  const b = putCard(kb.db, { title: 'Delivery', text: 'Shipping takes one day.' })
  const claim = putClaim(kb.db, { botId: 'ada', scope: { cardIds: [a.id] } })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  assert.equal((await botSearch(kb, 'ada', { q: 'money', provider: fakeProvider })).picked[0].title, 'Refunds')
  const initialMatrix = kb.bot('ada').__vectorMatrix
  await botSearch(kb, 'ada', { q: 'money', provider: fakeProvider })
  assert.equal(kb.bot('ada').__vectorMatrix, initialMatrix, 'unchanged vectors reuse the matrix')

  putClaim(kb.db, { id: claim.id, botId: 'ada', scope: { cardIds: [b.id] } })
  syncBot(kb, 'ada')
  assert.equal((await botSearch(kb, 'ada', { q: 'parcel', provider: fakeProvider })).picked[0].title, 'Delivery')
  assert.notEqual(kb.bot('ada').__vectorMatrix, initialMatrix)
  const beforeExternal = kb.bot('ada').__vectorMatrix

  const other = await openKnowledge(home)
  try {
    putClaim(other.db, { id: claim.id, botId: 'ada', scope: { cardIds: [a.id] } })
    syncBot(other, 'ada')
    assert.equal((await botSearch(kb, 'ada', { q: 'money', provider: fakeProvider })).picked[0].title, 'Refunds')
    assert.notEqual(kb.bot('ada').__vectorMatrix, beforeExternal)
  } finally { other.close() }
})

test('semantic search refuses unlabelled or different-model Bot vectors without running inference', async t => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'Refunds', text: 'Refunds take three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  let calls = 0
  const other = { ...fakeProvider, name: 'other:model', async embed() { calls++; throw new Error('must not run') } }
  const mismatched = await botSearch(kb, 'ada', { q: 'refund', provider: other })
  assert.equal(mismatched.mode, 'lexical')
  assert.equal(mismatched.semantic.status, 'model_mismatch')
  assert.equal(mismatched.picked.length, 1)
  assert.equal(calls, 0)
  kb.bot('ada').prepare("DELETE FROM meta WHERE key = 'embed_model'").run()
  const unknown = await botSearch(kb, 'ada', { q: 'refund', provider: fakeProvider })
  assert.equal(unknown.semantic.status, 'model_mismatch')
  assert.equal(unknown.semantic.model, null)
})

test('sync during model inference cannot return chunks from the old claim', async t => {
  const { kb, home } = await plane(t)
  const a = putCard(kb.db, { title: 'Old', text: 'Refunds are available.' })
  const b = putCard(kb.db, { title: 'New', text: 'Refunds are reviewed.' })
  const claim = putClaim(kb.db, { botId: 'ada', scope: { cardIds: [a.id] } })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { release = resolve })
  const slow = { ...fakeProvider, async embed(texts) { entered(); await wait; return fakeProvider.embed(texts) } }
  const pending = botSearch(kb, 'ada', { q: 'refund', provider: slow })
  await started
  const other = await openKnowledge(home)
  try {
    putClaim(other.db, { id: claim.id, botId: 'ada', scope: { cardIds: [b.id] } })
    syncBot(other, 'ada')
  } finally { other.close() }
  release()
  const answer = await pending
  assert.ok(answer.picked.length > 0)
  assert.ok(answer.picked.every(row => row.title === 'New'))
})

test('interrupted indexing records the model, rejects mixing, and skips a chunk edited during inference', async t => {
  const { kb } = await plane(t)
  const card = putCard(kb.db, { title: 'A', text: 'Refunds take three days.' })
  putCard(kb.db, { title: 'B', text: 'Shipping takes one day.' })
  let calls = 0
  const intermittent = { ...fakeProvider, async embed(texts) { if (++calls === 2) throw new Error('interrupted'); return fakeProvider.embed(texts) } }
  await assert.rejects(embedPending(kb.db, intermittent, { batch: 1 }), /interrupted/)
  assert.equal(embedStats(kb.db).model, fakeProvider.name)
  assert.equal(embedStats(kb.db).embedded, 1)
  await assert.rejects(embedPending(kb.db, { ...fakeProvider, name: 'other' }), /holds vectors from/)

  // Complete other work, then change this card before its new inference ends.
  await embedPending(kb.db, fakeProvider)
  putCard(kb.db, { id: card.id, title: 'A', text: 'Refunds take four days.' })
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { release = resolve })
  const slow = { ...fakeProvider, async embed(texts) { entered(); await wait; return fakeProvider.embed(texts) } }
  const indexing = embedPending(kb.db, slow, { batch: 1, limit: 1 })
  await started
  putCard(kb.db, { id: card.id, title: 'A', text: 'Refunds take five days.' })
  release()
  const result = await indexing
  assert.equal(result.processed, 0)
  assert.ok(result.pending > 0)
  assert.equal(kb.db.prepare('SELECT vector FROM chunks WHERE card_id = ?').get(card.id).vector, null)
  await assert.rejects(embedPending(kb.db, fakeProvider, { batch: 0 }), /batch/)
})

test('a model change during query inference falls back instead of comparing different vectors', async t => {
  const { kb, home } = await plane(t)
  putCard(kb.db, { title: 'Refunds', text: 'Refunds take three days.' })
  putClaim(kb.db, { botId: 'ada', scope: {} })
  await embedPending(kb.db, fakeProvider)
  syncBot(kb, 'ada')
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { release = resolve })
  const slow = { ...fakeProvider, async embed(texts) { entered(); await wait; return fakeProvider.embed(texts) } }
  const pending = botSearch(kb, 'ada', { q: 'refund', provider: slow })
  await started
  const other = await openKnowledge(home)
  try {
    await embedPending(other.db, { ...fakeProvider, name: 'other:model' }, { reembed: true })
    syncBot(other, 'ada')
  } finally { other.close() }
  release()
  const answer = await pending
  assert.equal(answer.mode, 'lexical')
  assert.equal(answer.semantic.status, 'model_mismatch')
  assert.equal(answer.semantic.model, 'other:model')
  assert.equal(answer.picked[0].title, 'Refunds')
})

test('invalid embedding batches do not write vectors and legacy unlabelled vectors are not mixed', async t => {
  const { kb } = await plane(t)
  putCard(kb.db, { title: 'A', text: 'Refunds take three days.' })
  const invalid = { ...fakeProvider, async embed() { return [Float32Array.from([NaN])] } }
  await assert.rejects(embedPending(kb.db, invalid), /invalid vector/)
  assert.equal(embedStats(kb.db).embedded, 0)
  await embedPending(kb.db, fakeProvider)
  kb.db.prepare("DELETE FROM meta WHERE key = 'embed_model'").run()
  await assert.rejects(embedPending(kb.db, fakeProvider), /unknown model/)
  assert.equal(embedStats(kb.db).embedded, 1)
})
