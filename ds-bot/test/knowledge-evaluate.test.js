import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { evaluateKnowledge, loadEvaluationDataset } from '../src/host/knowledge/evaluate.js'

const provider = {
  name: 'test:retrieval@2', dim: 2,
  format: (kind, { text, title = '' }) => `${kind} ${title} ${text}`,
  async embed(texts) { return texts.map(text => /refund|money/i.test(text) ? Float32Array.from([1, 0]) : Float32Array.from([0, 1])) },
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-evaluation-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'dataset.json'), doc = join(dir, 'refund.md')
  await writeFile(doc, 'Refund policy: refunds take three days. '.repeat(30))
  const data = {
    documents: [{ id: 'refund', path: 'refund.md' }, { id: 'parking', title: 'Parking', text: 'Parking is behind the building. '.repeat(20) }],
    queries: [{ text: 'when is my money returned', relevant: ['refund'] }, { text: 'where is parking', relevant: ['parking'] }],
  }
  await writeFile(path, JSON.stringify(data))
  return { dir, path, doc, data }
}

test('evaluation compares actual isolated hybrid search without changing source files', async t => {
  const { dir, path, doc } = await fixture(t)
  const original = await readFile(doc, 'utf8')
  const dataset = await loadEvaluationDataset(path)
  assert.equal(dataset.documents[0].title, 'refund')
  const report = await evaluateKnowledge(dataset, { provider, settings: [{ size: 200, overlap: 20 }, { size: 400, overlap: 50 }], k: 2, tempRoot: dir })
  assert.equal(report.model, provider.name)
  assert.equal(report.budget, 5000)
  assert.equal(report.reports.length, 2)
  assert.doesNotMatch(JSON.stringify(report), /when is my money returned|refunds take three days/i)
  for (const result of report.reports) {
    assert.equal(result.hitRate, 1)
    assert.equal(result.meanRecall, 1)
    assert.equal(result.mrr, 1)
    assert.equal(result.lexicalOnly, 0)
    assert.ok(result.chunks > 0)
    assert.equal(result.chunks, result.indexed)
    assert.equal(result.results[0].returned[0], 'refund')
    assert.equal(result.results[1].returned[0], 'parking')
  }
  assert.ok(report.reports[0].chunks > report.reports[1].chunks)
  assert.equal(await readFile(doc, 'utf8'), original)
  assert.deepEqual((await readdir(dir)).sort(), ['dataset.json', 'refund.md'])
})

test('evaluation rejects incorrect labels and invalid chunk settings before inference', async t => {
  const { path, data } = await fixture(t)
  data.queries[0].relevant = ['missing']
  await writeFile(path, JSON.stringify(data))
  await assert.rejects(loadEvaluationDataset(path), /existing relevant/)
  await assert.rejects(evaluateKnowledge({ documents: [{}], queries: [{}] }, { provider, settings: [{ size: 200, overlap: 100 }] }), /overlap/)
})

test('evaluation cleans its temporary store after embedding errors', async t => {
  const { dir, path } = await fixture(t)
  const dataset = await loadEvaluationDataset(path)
  await assert.rejects(evaluateKnowledge(dataset, { provider: { ...provider, async embed() { throw new Error('inference failed') } }, settings: [{ size: 200, overlap: 20 }], tempRoot: dir }), /inference failed/)
  assert.deepEqual((await readdir(dir)).sort(), ['dataset.json', 'refund.md'])
})


test('evaluation refuses invalid UTF-8 in a referenced file', async t => {
  const { path, doc } = await fixture(t)
  await writeFile(doc, Buffer.from([0xff]))
  await assert.rejects(loadEvaluationDataset(path), /encoded|utf-8/i)
})

test('CLI validates settings before starting model inference', async t => {
  const { path } = await fixture(t)
  const run = spawnSync(process.execPath, ['scripts/evaluate-knowledge.mjs', '--dataset', path, '--settings', '200:100'], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /overlap/)
  assert.doesNotMatch(run.stderr, /Loading the model/)
})


test('reported hit rate, recall and reciprocal rank reflect labelled misses', async t => {
  const { dir } = await fixture(t)
  const dataset = {
    documents: [{ id: 'first', title: 'First', text: 'Alpha document.' }, { id: 'second', title: 'Second', text: 'Beta document.' }],
    queries: [{ text: 'unmatchedquery', relevant: ['second'] }, { text: 'otherunmatched', relevant: ['first', 'second'] }],
  }
  const tiedProvider = { name: 'test:tie@2', dim: 2, async embed(texts) { return texts.map(() => Float32Array.from([1, 0])) } }
  const result = await evaluateKnowledge(dataset, { provider: tiedProvider, settings: [{ size: 200, overlap: 20 }], k: 1, tempRoot: dir })
  assert.equal(result.reports[0].hitRate, 0.5)
  assert.equal(result.reports[0].meanRecall, 0.25)
  assert.equal(result.reports[0].mrr, 0.5)
})
