import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { browseBotDocuments, outlineBotDocument, readBotDocument } from '../src/host/knowledge/bot-documents.js'
import { deleteClaim, openKnowledge, putCard, putClaim, syncBot } from '../src/host/knowledge/store.js'

async function plane(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-knowledge-documents-'))
  const kb = await openKnowledge(home)
  t.after(() => { kb.close(); rmSync(home, { recursive: true, force: true }) })
  return kb
}

test('browse paginates claimed directories and documents and reports truncation', async t => {
  const kb = await plane(t), root = '0123456789abcdef'
  for (let i = 0; i < 65; i++) putCard(kb.db, { id: `file-${i}`, title: `File ${i}`, source: `markdown:${root}:frontend/item-${String(i).padStart(2, '0')}.md`, text: `Document ${i}` })
  putCard(kb.db, { id: 'secret', title: 'Secret', source: `markdown:${root}:backend/private.md`, text: 'Not authorized' })
  const claim = putClaim(kb.db, { botId: 'alpha', scope: { cardIds: Array.from({ length: 65 }, (_, i) => `file-${i}`) } })
  syncBot(kb, 'alpha')
  assert.deepEqual(browseBotDocuments(kb, 'alpha', { root }).items.map(item => item.name), ['frontend'])
  const first = browseBotDocuments(kb, 'alpha', { root, path: 'frontend' })
  const second = browseBotDocuments(kb, 'alpha', { root, path: 'frontend', offset: first.nextOffset })
  assert.equal(first.items.length, 50)
  assert.equal(second.items.length, 15)
  assert.equal(second.nextOffset, null)
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 65)
  assert.throws(() => browseBotDocuments(kb, 'alpha', { root, path: '../backend' }), /Invalid category/)
  assert.throws(() => readBotDocument(kb, 'alpha', { id: 'secret' }), /not available/)
  const other = putClaim(kb.db, { botId: 'alpha', scope: { cardIds: ['file-0'] } })
  deleteClaim(kb.db, claim.id)
  assert.equal(browseBotDocuments(kb, 'alpha', { root, path: 'frontend' }).items.length, 1, 'overlapping remaining claim keeps its document')
  deleteClaim(kb.db, other.id)
  assert.deepEqual(browseBotDocuments(kb, 'alpha').items, [], 'revocation applies without waiting for sync')

  putClaim(kb.db, { botId: 'beta', scope: { limit: 2 } })
  assert.equal(syncBot(kb, 'beta').truncated, true)
  assert.equal(browseBotDocuments(kb, 'beta').truncated, true)
})

test('outline pagination and document pages require a stable version and valid offsets', async t => {
  const kb = await plane(t)
  const text = Array.from({ length: 65 }, (_, i) => i === 0 ? 'Heading 0\n=========\nText 0' : `## Heading ${i}\nText ${i}`).join('\n')
  const card = putCard(kb.db, { title: 'Guide', text })
  putClaim(kb.db, { botId: 'alpha', scope: { cardIds: [card.id] } })
  syncBot(kb, 'alpha')
  const first = outlineBotDocument(kb, 'alpha', { id: card.id })
  assert.equal(first.headings.length, 50)
  assert.throws(() => outlineBotDocument(kb, 'alpha', { id: card.id, offset: 50 }), /version is required/)
  const second = outlineBotDocument(kb, 'alpha', { id: card.id, offset: first.nextOffset, version: first.version })
  assert.equal(second.headings.length, 15)
  assert.equal(second.headings[0].title, 'Heading 50')
  assert.match(readBotDocument(kb, 'alpha', { id: card.id, offset: second.headings[0].offset, version: first.version }).text, /^## Heading 50/)
  for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2']) assert.throws(() => readBotDocument(kb, 'alpha', { id: card.id, offset }), /offset/)
  assert.throws(() => readBotDocument(kb, 'alpha', { id: card.id, version: 'old' }), /changed/)
})
