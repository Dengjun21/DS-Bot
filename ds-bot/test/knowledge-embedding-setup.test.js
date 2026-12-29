import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { createProvider } from '../src/host/knowledge/embed.js'
import { createEmbeddingSetup } from '../src/host/knowledge/embedding-setup.js'
import { createWorkerProvider } from '../src/host/knowledge/worker-provider.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('setup is opt-in, reports progress, deduplicates requests and verifies inference', async () => {
  let calls = 0, finish, report
  const setup = createEmbeddingSetup({ embed(texts, options) {
    calls++
    assert.deepEqual(texts, ['Knowledge setup check'])
    report = options.onProgress
    return new Promise(resolve => { finish = resolve })
  } })
  assert.equal(setup.status().state, 'idle')
  assert.equal(setup.start().state, 'running')
  setup.start()
  await tick()
  assert.equal(calls, 1)
  report({ status: 'progress', file: 'model.onnx', loaded: 3, total: 10 })
  assert.deepEqual(setup.status().progress, { status: 'progress', file: 'model.onnx', loaded: 3, total: 10 })
  finish([[1]])
  await tick()
  assert.equal(setup.status().state, 'ready')
  setup.start()
  assert.equal(calls, 1)
})

test('failure can be retried and read-only setup cannot start', async () => {
  let writable = false, calls = 0
  const setup = createEmbeddingSetup({ async embed() { if (++calls === 1) throw new Error('network') } }, { allowed: () => writable })
  assert.throws(() => setup.start(), /read-only/)
  writable = true
  setup.start()
  await tick()
  assert.equal(setup.status().state, 'error')
  setup.start()
  await tick()
  assert.equal(setup.status().state, 'ready')
})

test('worker progress is delivered without completing the embedding request', async t => {
  const worker = createWorkerProvider({ workerPath: fileURLToPath(new URL('./fixtures/knowledge-embedding-worker.mjs', import.meta.url)), timeoutMs: 5000 })
  t.after(() => worker.close())
  const progress = []
  const vectors = await worker.embed(['progress'], { onProgress: event => progress.push(event) })
  assert.deepEqual(progress, [{ status: 'progress', file: 'weights', loaded: 50, total: 100 }])
  assert.equal(vectors[0].length, 768)
  assert.equal((await worker.embed(['progress'], { onProgress() { throw new Error('listener') } }))[0][0], 1)
})

test('a normal request queued during setup does not time out and kill the download', async t => {
  const worker = createWorkerProvider({ workerPath: fileURLToPath(new URL('./fixtures/knowledge-embedding-worker.mjs', import.meta.url)), timeoutMs: 100 })
  t.after(() => worker.close())
  const setup = worker.embed(['slow-setup'], { preparing: true, timeoutMs: 1000 })
  const query = worker.embed(['queued-during-setup'])
  const [prepared, result] = await Promise.all([setup, query])
  assert.equal(prepared[0].length, 768)
  assert.equal(result[0].length, 768)
})

test('pipeline receives the writable model cache directory', async t => {
  const source = `export async function pipeline(_task, _model, options) { globalThis.__knowledgeTestOptions = options; return async () => ({ data: new Float32Array(768) }) }`
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === '@huggingface/transformers') return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
    return nextResolve(specifier, context)
  } })
  t.after(() => { hook.deregister(); delete globalThis.__knowledgeTestOptions })
  const provider = await createProvider({ cacheDir: '/writable/model-cache' })
  assert.equal(globalThis.__knowledgeTestOptions.cache_dir, '/writable/model-cache')
  assert.equal((await provider.embed(['test']))[0].length, 768)
})

test('worker passes its cache directory to the child process', async t => {
  const worker = createWorkerProvider({ workerPath: fileURLToPath(new URL('./fixtures/knowledge-embedding-worker.mjs', import.meta.url)), cacheDir: '/writable/model-cache', timeoutMs: 5000 })
  t.after(() => worker.close())
  const progress = []
  await worker.embed(['check-cache'], { onProgress: event => progress.push(event) })
  assert.equal(progress[0].file, '/writable/model-cache')
})
