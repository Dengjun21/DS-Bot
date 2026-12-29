import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBotSyncQueue } from '../src/host/knowledge/bot-sync.js'
import { knowledgeOwner } from '../src/host/knowledge/owner.js'
import { listClaims, openKnowledge, putCard, putClaim, syncBot } from '../src/host/knowledge/store.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(fn) {
  for (let i = 0; i < 100; i++) { const result = fn(); if (result) return result; await tick() }
  assert.fail('Bot sync did not reach the expected state')
}
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'knowledge-bot-sync-'))
  const kb = await openKnowledge(home)
  t.after(async () => { kb.close(); await rm(home, { recursive: true, force: true }) })
  const card = putCard(kb.db, { title: 'Reference', kind: 'note', text: 'Distinctive reference content' })
  const rt = { botOf: id => ['alpha', 'beta'].includes(id) ? { id } : null }
  return { kb, rt, card }
}

test('claim and pending sync are atomic; failed validation creates neither', async t => {
  const { kb, rt, card } = await setup(t)
  await assert.rejects(knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: card.id }, { markSync() { throw new Error('queue unavailable') } }), /queue unavailable/)
  assert.equal(listClaims(kb.db, 'alpha').length, 0)
  const queue = createBotSyncQueue(kb, { allowed: () => false })
  t.after(() => queue.close())
  await assert.rejects(knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: 'missing' }, { markSync: queue.mark }))
  assert.equal(queue.status('alpha').state, 'idle')
  await knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: card.id }, { markSync: queue.mark })
  assert.equal(listClaims(kb.db, 'alpha').length, 1)
  assert.equal(queue.status('alpha').state, 'queued')
})

test('pending Bot updates survive restart, and a failed update is visible and retryable', async t => {
  const { kb, rt, card } = await setup(t)
  const first = createBotSyncQueue(kb, { allowed: () => false })
  await knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: card.id }, { markSync: first.mark })
  first.close()
  let fail = true
  const resumed = createBotSyncQueue(kb, { sync: (kb, id) => { if (fail) throw new Error('database busy'); return syncBot(kb, id) } })
  t.after(() => resumed.close())
  const failed = await until(() => { const state = resumed.status('alpha'); return state.state.startsWith('error:') && state })
  assert.match(failed.state, /database busy/)
  assert.equal(listClaims(kb.db, 'alpha').length, 1)
  fail = false
  const observed = resumed.observed('alpha')
  const result = await knowledgeOwner(kb, rt, 'sync', { botId: 'alpha' })
  resumed.completeManual('alpha', observed, result)
  assert.equal(resumed.status('alpha').state, 'complete')
  assert.equal(resumed.status('alpha').lastSync.cards, 1)
})

test('a manual sync cannot acknowledge a newer queued claim change', async t => {
  const { kb } = await setup(t)
  const queue = createBotSyncQueue(kb, { allowed: () => false })
  t.after(() => queue.close())
  queue.mark('alpha')
  const previous = queue.observed('alpha')
  queue.mark('alpha')
  queue.completeManual('alpha', previous, { cards: 0, truncated: false })
  assert.equal(queue.status('alpha').state, 'queued')
})

test('a newer claim change is not lost when an automatic sync finishes', async t => {
  const { kb } = await setup(t)
  let calls = 0, queue
  queue = createBotSyncQueue(kb, { sync: (kb, id) => {
    calls++
    const result = syncBot(kb, id)
    if (calls === 1) queue.mark(id)
    return result
  } })
  t.after(() => queue.close())
  queue.mark('alpha'); queue.kick()
  await until(() => calls === 2 && queue.status('alpha').state === 'complete')
  assert.equal(calls, 2)
})

test('an older failed sync cannot overwrite a newer queued claim change', async t => {
  const { kb } = await setup(t)
  let calls = 0, queue
  queue = createBotSyncQueue(kb, { sync: (kb, id) => {
    calls++
    if (calls === 1) { queue.mark(id); throw new Error('old failure') }
    return syncBot(kb, id)
  } })
  t.after(() => queue.close())
  queue.mark('alpha'); queue.kick()
  await until(() => calls === 2 && queue.status('alpha').state === 'complete')
  assert.equal(calls, 2)
})


test('an external claim change during sync is rebuilt instead of being lost', async t => {
  const { kb, rt, card } = await setup(t)
  const extra = putCard(kb.db, { title: 'Second', kind: 'note', text: 'Another reference' })
  const other = await openKnowledge(kb.home)
  t.after(() => other.close())
  const otherQueue = createBotSyncQueue(other, { allowed: () => false })
  t.after(() => otherQueue.close())
  let calls = 0
  const queue = createBotSyncQueue(kb, { sync: (kb, id) => {
    const result = syncBot(kb, id)
    if (++calls === 1) {
      other.db.exec('BEGIN IMMEDIATE')
      try {
        putClaim(other.db, { botId: id, scope: { cardIds: [extra.id] } })
        otherQueue.mark(id)
        other.db.exec('COMMIT')
      } catch (error) { other.db.exec('ROLLBACK'); throw error }
    }
    return result
  } })
  t.after(() => queue.close())
  await knowledgeOwner(kb, rt, 'claim', { botId: 'alpha', cardId: card.id }, { markSync: queue.mark })
  queue.kick()
  await until(() => calls === 2 && queue.status('alpha').state === 'complete')
  assert.equal(kb.bot('alpha').prepare('SELECT count(DISTINCT card_id) AS n FROM docs').get().n, 2)
})
