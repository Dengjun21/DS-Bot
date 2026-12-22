import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importMarkdown } from '../src/host/knowledge/markdown.js'
import { createIndexJobs } from '../src/host/knowledge/index-job.js'
import { openKnowledge } from '../src/host/knowledge/store.js'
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
