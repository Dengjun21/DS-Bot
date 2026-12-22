import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importMarkdown } from '../src/host/knowledge/markdown.js'
import { knowledgeOwner } from '../src/host/knowledge/owner.js'
import { botSearch, listClaims, openKnowledge } from '../src/host/knowledge/store.js'

test('owner batches only selected files, validates first, and reuses individual claim identity', async t => {
  const home = await mkdtemp(join(tmpdir(), 'knowledge-owner-batch-'))
  const root = join(home, 'docs')
  await mkdir(join(root, 'frontend'), { recursive: true })
  await writeFile(join(root, 'frontend', 'vue.md'), 'Vueunique components')
  await writeFile(join(root, 'frontend', 'react.md'), 'Reactunique components')
  await writeFile(join(root, 'private.md'), 'Excludedunique private content')
  const kb = await openKnowledge(home)
  t.after(async () => { kb.close(); await rm(home, { recursive: true, force: true }) })
  const imported = await importMarkdown(kb, root)
  const rt = { botOf: id => id === 'alpha' || id === 'beta' ? { id } : undefined }
  const files = await knowledgeOwner(kb, rt, 'files', { root: imported.rootId, category: 'frontend' })
  const ids = files.items.map(item => item.id)
  assert.equal(ids.length, 2)
  for (const cardIds of [[], [ids[0], 'missing'], Array(1001).fill(ids[0])]) {
    await assert.rejects(knowledgeOwner(kb, rt, 'claim-files', { botId: 'alpha', root: imported.rootId, cardIds }))
    assert.equal(listClaims(kb.db, 'alpha').length, 0, 'an invalid batch must not create partial or all-files claims')
  }
  await assert.rejects(knowledgeOwner(kb, rt, 'claim-files', { botId: 'alpha', root: '0000000000000000', cardIds: ids }))
  await assert.rejects(knowledgeOwner(kb, rt, 'claim-files', { botId: '../bad', root: imported.rootId, cardIds: ids }))
  const batch = await knowledgeOwner(kb, rt, 'claim-files', { botId: 'alpha', root: imported.rootId, cardIds: [...ids].reverse() })
  assert.deepEqual(batch.scope.cardIds, [...ids].sort())
  assert.match(batch.label, /Selected files \(2\)/)
  const repeated = await knowledgeOwner(kb, rt, 'claim-files', { botId: 'alpha', root: imported.rootId, cardIds: [ids[0], ids[1], ids[0]] })
  assert.equal(repeated.id, batch.id, 'selection order and duplicates do not create extra claims')
  assert.equal(listClaims(kb.db, 'alpha').length, 1)
  assert.equal((await knowledgeOwner(kb, rt, 'sync', { botId: 'alpha' })).cards, 2)
  assert.ok((await botSearch(kb, 'alpha', { q: 'Vueunique' })).picked.length > 0)
  assert.equal((await botSearch(kb, 'alpha', { q: 'Excludedunique' })).picked.length, 0)
  assert.equal((await botSearch(kb, 'beta', { q: 'Vueunique' })).picked.length, 0)
  await knowledgeOwner(kb, rt, 'unclaim', { botId: 'alpha', id: batch.id })
  await knowledgeOwner(kb, rt, 'sync', { botId: 'alpha' })
  assert.equal((await botSearch(kb, 'alpha', { q: 'Vueunique' })).picked.length, 0)
  const single = await knowledgeOwner(kb, rt, 'claim-files', { botId: 'alpha', root: imported.rootId, cardIds: [ids[0]] })
  const oldStyle = await knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: ids[0] })
  assert.equal(single.id, oldStyle.id, 'single-file batch interoperates with existing owner claims')
})


test('owner pagination accepts large safe offsets and rejects invalid offsets', async t => {
  const home = await mkdtemp(join(tmpdir(), 'knowledge-owner-offset-'))
  const kb = await openKnowledge(home)
  t.after(async () => { kb.close(); await rm(home, { recursive: true, force: true }) })
  for (const action of ['drafts', 'lessons']) {
    const result = await knowledgeOwner(kb, {}, action, { offset: 1000100 })
    assert.deepEqual(result, { total: 0, items: [] })
    for (const offset of [-1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(knowledgeOwner(kb, {}, action, { offset }), /Invalid offset/)
    }
  }
})
