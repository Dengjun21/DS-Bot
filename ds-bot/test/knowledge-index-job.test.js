import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { categoryTag, importMarkdown } from '../src/host/knowledge/markdown.js'
import { createIndexJobs } from '../src/host/knowledge/index-job.js'
import { botVectorStats, deleteClaim, getCard, listClaims, openKnowledge, putCard, putClaim, setEmbedModel, syncBot } from '../src/host/knowledge/store.js'
import { DEFAULT_PROVIDER_NAME } from '../src/host/knowledge/worker-provider.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(fn) {
  for (let i = 0; i < 100; i++) { const value = fn(); if (value) return value; await tick() }
  assert.fail('background indexing did not reach the expected state')
}
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-background-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kb = await openKnowledge(join(dir, 'home'))
  t.after(() => kb.close())
  const folder = name => { const p = join(dir, name); mkdirSync(p); writeFileSync(join(p, 'file.md'), 'A meaningful document. '.repeat(90)); return p }
  return { kb, first: await importMarkdown(kb, folder('first')), second: await importMarkdown(kb, folder('second')) }
}
function worker(embed = async texts => texts.map(() => new Float32Array(768).fill(0.1))) {
  return { name: DEFAULT_PROVIDER_NAME, dim: 768, embed, close() {} }
}

test('background job indexes only the chosen root and retains previous vectors', async t => {
  const { kb, first, second } = await setup(t)
  const jobs = createIndexJobs(kb, worker(), { batch: 1 })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.ok(done.embedded > 1)
  assert.equal(done.pending, 0)
  assert.equal(jobs.status(second.rootId).embedded, 0)
  jobs.enqueue(first.rootId)
  await until(() => jobs.status(first.rootId).state === 'complete')
  assert.equal(jobs.status(first.rootId).embedded, done.embedded)
})

test('pause finishes the current batch and resume continues without losing vectors', async t => {
  const { kb, first } = await setup(t)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const jobs = createIndexJobs(kb, worker(async texts => { calls++; if (calls === 1) await gate; return texts.map(() => new Float32Array(768).fill(0.1)) }), { batch: 1 })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  await until(() => calls === 1)
  assert.equal(jobs.pause(first.rootId).state, 'paused')
  release()
  await until(() => jobs.status(first.rootId).embedded === 1)
  assert.equal(jobs.status(first.rootId).state, 'paused')
  jobs.enqueue(first.rootId)
  await until(() => jobs.status(first.rootId).state === 'complete')
  assert.ok(calls > 1)
})

test('queued work resumes after reopening and failures need an explicit retry', async t => {
  const { kb, first } = await setup(t)
  let allowed = false
  const jobs = createIndexJobs(kb, worker(), { batch: 1, allowed: () => allowed })
  jobs.enqueue(first.rootId)
  await tick()
  assert.equal(jobs.status(first.rootId).embedded, 0)
  await jobs.close()
  let fail = true
  const resumed = createIndexJobs(kb, worker(async texts => { if (fail) throw new Error('test failure'); return texts.map(() => new Float32Array(768).fill(0.1)) }), { batch: 1 })
  t.after(() => resumed.close())
  const failed = await until(() => { const s = resumed.status(first.rootId); return s.state.startsWith('error:') && s })
  assert.match(failed.state, /test failure/)
  assert.equal(failed.embedded, 0)
  fail = false
  resumed.enqueue(first.rootId)
  await until(() => resumed.status(first.rootId).state === 'complete')
})


test('completed indexing automatically syncs only Bots with matching claims', async t => {
  const { kb, first, second } = await setup(t)
  const firstCard = kb.db.prepare('SELECT id FROM cards WHERE source LIKE ?').get(`markdown:${first.rootId}:%`).id
  const secondCard = kb.db.prepare('SELECT id FROM cards WHERE source LIKE ?').get(`markdown:${second.rootId}:%`).id
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  putClaim(kb.db, { botId: 'bot-a', scope: { cardIds: [secondCard] } })
  putClaim(kb.db, { botId: 'bot-b', scope: { cardIds: [firstCard] } })
  putClaim(kb.db, { botId: 'bot-c', scope: { cardIds: [secondCard] } })
  putClaim(kb.db, { botId: 'deleted-bot', scope: { cardIds: [firstCard] } })
  const calls = []
  const jobs = createIndexJobs(kb, worker(), { batch: 1, canSync: id => id !== 'deleted-bot', sync: (kb, id) => { calls.push(id); return syncBot(kb, id) } })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.deepEqual(calls, ['bot-a', 'bot-b'])
  assert.equal(done.lastSync.bots, 2)
  assert.equal(done.lastSync.truncated, false)
  assert.ok(done.lastSync.at > 0)
  assert.ok(botVectorStats(kb, 'bot-a').embedded > 0)
  assert.ok(botVectorStats(kb, 'bot-b').embedded > 0)
  assert.ok(botVectorStats(kb, 'bot-a').pending > 0, 'sync rebuilds all claims, including another unindexed folder')
  assert.equal(listClaims(kb.db, 'bot-c')[0].synced, 0)
  assert.equal(listClaims(kb.db, 'deleted-bot')[0].synced, 0)
})

test('sync failure is visible and can be retried even after all chunks are indexed', async t => {
  const { kb, first } = await setup(t)
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  let fail = true
  const jobs = createIndexJobs(kb, worker(), { sync: (kb, id) => { if (fail) throw new Error('copy failed'); return syncBot(kb, id) } })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  const failed = await until(() => { const s = jobs.status(first.rootId); return s.state.startsWith('error:') && s })
  assert.equal(failed.pending, 0)
  assert.match(failed.state, /copy failed/)
  assert.equal(failed.lastSync, null)
  fail = false
  jobs.enqueue(first.rootId)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.equal(done.lastSync.bots, 1)
  assert.ok(botVectorStats(kb, 'bot-a').embedded > 0)
})

test('a claim removed before the automatic sync is not copied', async t => {
  const { kb, first } = await setup(t)
  const claim = putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  const calls = []
  const jobs = createIndexJobs(kb, worker(), { batch: 1, sync: (kb, id) => { calls.push(id); return syncBot(kb, id) } })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  await until(() => jobs.status(first.rootId).state === 'syncing')
  deleteClaim(kb.db, claim.id)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.deepEqual(calls, [])
  assert.equal(done.lastSync.bots, 0)
})

test('an interrupted syncing phase resumes on restart without re-embedding', async t => {
  const { kb, first } = await setup(t)
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  const firstJob = createIndexJobs(kb, worker())
  firstJob.enqueue(first.rootId)
  await until(() => firstJob.status(first.rootId).state === 'syncing')
  await firstJob.close()
  assert.equal(firstJob.status(first.rootId).state, 'syncing')
  let embeddings = 0
  const resumed = createIndexJobs(kb, worker(async texts => { embeddings++; return texts.map(() => new Float32Array(768).fill(0.1)) }))
  t.after(() => resumed.close())
  const done = await until(() => { const s = resumed.status(first.rootId); return s.state === 'complete' && s })
  assert.equal(embeddings, 0)
  assert.equal(done.lastSync.bots, 1)
  assert.ok(botVectorStats(kb, 'bot-a').embedded > 0)
})


test('a Bot that claims the folder during the syncing phase is included', async t => {
  const { kb, first } = await setup(t)
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  const calls = []
  const jobs = createIndexJobs(kb, worker(), { sync: (kb, id) => {
    calls.push(id)
    const result = syncBot(kb, id)
    if (id === 'bot-a') putClaim(kb.db, { botId: 'bot-b', scope: { tags: [categoryTag(first.rootId)] } })
    return result
  } })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.deepEqual(calls, ['bot-a', 'bot-b'])
  assert.equal(done.lastSync.bots, 2)
})

test('changes during syncing are re-indexed before the job completes', async t => {
  const { kb, first } = await setup(t)
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  let calls = 0
  const jobs = createIndexJobs(kb, worker(), { sync: (kb, id) => {
    const result = syncBot(kb, id)
    if (++calls === 1) {
      const id = kb.db.prepare('SELECT id FROM cards WHERE source LIKE ?').get(`markdown:${first.rootId}:%`).id
      const card = getCard(kb.db, id)
      putCard(kb.db, { ...card, text: card.text + ' Updated.' })
    }
    return result
  } })
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  const done = await until(() => { const s = jobs.status(first.rootId); return s.state === 'complete' && s })
  assert.equal(done.pending, 0)
  assert.equal(calls, 2)
  assert.equal(botVectorStats(kb, 'bot-a').pending, 0)
})

test('incompatible pre-existing vectors do not trigger an automatic Bot sync', async t => {
  const { kb, first } = await setup(t)
  const jobs = createIndexJobs(kb, worker())
  t.after(() => jobs.close())
  jobs.enqueue(first.rootId)
  await until(() => jobs.status(first.rootId).state === 'complete')
  putClaim(kb.db, { botId: 'bot-a', scope: { tags: [categoryTag(first.rootId)] } })
  setEmbedModel(kb.db, 'another:model')
  jobs.enqueue(first.rootId)
  const failed = await until(() => { const s = jobs.status(first.rootId); return s.state.startsWith('error:') && s })
  assert.match(failed.state, /model mismatch/)
  assert.equal(listClaims(kb.db, 'bot-a')[0].synced, 0)
})


test('reviewed-lesson indexing only embeds notes and syncs matching claims', async t => {
  const { kb, first } = await setup(t)
  const note = putCard(kb.db, { title: 'Approved lesson', kind: 'note', text: 'Semantic lesson reference.' })
  putClaim(kb.db, { botId: 'bot-a', scope: { cardIds: [note.id] } })
  putClaim(kb.db, { botId: 'bot-b', scope: { tags: [categoryTag(first.rootId)] } })
  const calls = []
  const jobs = createIndexJobs(kb, worker(), { sync: (kb, id) => { calls.push(id); return syncBot(kb, id) } })
  t.after(() => jobs.close())
  jobs.enqueue('lessons')
  const done = await until(() => { const s = jobs.status('lessons'); return s.state === 'complete' && s })
  assert.equal(done.pending, 0)
  assert.equal(done.embedded, 1)
  assert.deepEqual(calls, ['bot-a'])
  assert.equal(botVectorStats(kb, 'bot-a').embedded, 1)
  assert.equal(jobs.status(first.rootId).embedded, 0)
  assert.equal(listClaims(kb.db, 'bot-b')[0].synced, 0)
  assert.throws(() => jobs.status('invalid-root'), /Invalid root/)
})

test('lesson indexing errors stay retryable without syncing unindexed copies', async t => {
  const { kb } = await setup(t)
  const note = putCard(kb.db, { title: 'Lesson', kind: 'note', text: 'A lesson.' })
  putClaim(kb.db, { botId: 'bot-a', scope: { cardIds: [note.id] } })
  let fail = true
  const jobs = createIndexJobs(kb, worker(async texts => { if (fail) throw new Error('model unavailable'); return texts.map(() => new Float32Array(768).fill(0.1)) }))
  t.after(() => jobs.close())
  jobs.enqueue('lessons')
  const failed = await until(() => { const s = jobs.status('lessons'); return s.state.startsWith('error:') && s })
  assert.match(failed.state, /model unavailable/)
  assert.equal(listClaims(kb.db, 'bot-a')[0].synced, 0)
  fail = false
  jobs.enqueue('lessons')
  const done = await until(() => { const s = jobs.status('lessons'); return s.state === 'complete' && s })
  assert.equal(done.lastSync.bots, 1)
  assert.equal(botVectorStats(kb, 'bot-a').embedded, 1)
})

test('paused lesson batches stay paused across restart and can be resumed', async t => {
  const { kb } = await setup(t)
  putCard(kb.db, { title: 'Long note', kind: 'note', text: 'A detailed reviewed lesson. '.repeat(130) })
  let release, calls = 0
  const gate = new Promise(resolve => { release = resolve })
  const jobs = createIndexJobs(kb, worker(async texts => { calls++; await gate; return texts.map(() => new Float32Array(768).fill(0.1)) }), { batch: 1 })
  jobs.enqueue('lessons')
  await until(() => calls === 1)
  jobs.pause('lessons')
  release()
  await until(() => jobs.status('lessons').embedded === 1)
  await jobs.close()
  const resumed = createIndexJobs(kb, worker(), { batch: 1 })
  t.after(() => resumed.close())
  await tick()
  assert.equal(resumed.status('lessons').state, 'paused')
  assert.ok(resumed.status('lessons').pending > 0)
  resumed.enqueue('lessons')
  await until(() => resumed.status('lessons').state === 'complete')
})

test('queued lesson indexing resumes after host restart', async t => {
  const { kb } = await setup(t)
  const note = putCard(kb.db, { title: 'Note', kind: 'note', text: 'A reviewed lesson.' })
  putClaim(kb.db, { botId: 'bot-a', scope: { cardIds: [note.id] } })
  const first = createIndexJobs(kb, worker(), { allowed: () => false })
  first.enqueue('lessons')
  await first.close()
  const resumed = createIndexJobs(kb, worker())
  t.after(() => resumed.close())
  const done = await until(() => { const s = resumed.status('lessons'); return s.state === 'complete' && s })
  assert.equal(done.lastSync.bots, 1)
  assert.equal(botVectorStats(kb, 'bot-a').embedded, 1)
})

test('startup recovers unqueued notes and automatic enqueue respects pause and failure', async t => {
  const { kb } = await setup(t)
  putCard(kb.db, { title: 'Existing note', kind: 'note', text: 'Unindexed lesson.' })
  const jobs = createIndexJobs(kb, worker(), { allowed: () => false })
  assert.equal(jobs.status('lessons').state, 'queued')
  assert.equal(jobs.pause('lessons').state, 'paused')
  assert.equal(jobs.enqueueAutomatic('lessons').state, 'paused')
  kb.db.prepare("UPDATE meta SET value = 'error:worker failed' WHERE key = 'index_job:lessons'").run()
  assert.match(jobs.enqueueAutomatic('lessons').state, /^error:/)
  await jobs.close()
  const restarted = createIndexJobs(kb, worker())
  t.after(() => restarted.close())
  await tick()
  assert.match(restarted.status('lessons').state, /^error:/)
  restarted.enqueue('lessons')
  await until(() => restarted.status('lessons').state === 'complete')
})
