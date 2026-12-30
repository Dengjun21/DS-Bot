import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { run } from '../src/host/knowledge/cli.js'
import { knowledgePlugin } from '../src/host/knowledge/plugin.js'
import { getCard, openKnowledge, putClaim, syncBot } from '../src/host/knowledge/store.js'
import { prefixOf } from '../src/host/knowledge/embed.js'
import { createBotSyncQueue } from '../src/host/knowledge/bot-sync.js'
import { createWorkerProvider, DEFAULT_PROVIDER_NAME } from '../src/host/knowledge/worker-provider.js'
import * as entry from '../knowledge-plugin.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ds-knowledge-plugin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home'), folder = join(root, 'library')
  mkdirSync(join(folder, 'software', 'frontend', 'vue'), { recursive: true })
  mkdirSync(join(folder, 'software', 'backend'), { recursive: true })
  writeFileSync(join(folder, 'software', 'frontend', 'vue', 'layout.md'), 'The Vue login panel uses the visual viewport for mobile keyboards.')
  writeFileSync(join(folder, 'software', 'backend', 'sessions.md'), 'The backend renews sessions before expiry.')
  return { home, folder }
}

function hostFor(home) {
  const tools = new Map(), disposers = [], prompts = []
  const bots = { a: 'bot-a', b: 'bot-b', 'group-a': 'bot-a' }
  return {
    tools, disposers, prompts,
    host: {
      rt: { home, selfOf: session => bots[session], botOf: id => id ? { id } : undefined, readOnly: () => undefined },
      defineTool: x => x,
      registerTool: tool => tools.set(tool.name, tool),
      onDispose: fn => disposers.push(fn),
      addSystemPrompt: text => prompts.push(text),
    },
    async dispose() { for (const fn of disposers.reverse()) await fn() },
  }
}

const exec = session => ({ agent: { id: session } })

test('owner imports a folder, claims a category and syncs; Bots search only their own copies and propose drafts', async t => {
  const { home, folder } = fixture(t)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ bots: { 'bot-a': { id: 'bot-a', name: 'Alpha', role: 'Engineer' } } }))
  assert.deepEqual(await run(['bots', '--home', home]), [{ id: 'bot-a', name: 'Alpha', role: 'Engineer' }])
  const imported = await run(['import', '--home', home, '--folder', folder])
  assert.equal(imported.files, 2)
  const folders = await run(['folders', '--home', home, '--root', imported.rootId])
  assert.deepEqual(folders.map(x => x.category), ['.', 'software', 'software/backend', 'software/frontend', 'software/frontend/vue'])
  const files = await run(['files', '--home', home, '--root', imported.rootId, '--category', 'software/frontend'])
  assert.equal(files.length, 1)
  const single = await run(['claim', '--home', home, '--bot', 'bot-b', '--card', files[0].id])
  assert.deepEqual(single.scope.cardIds, [files[0].id])
  const claimArgs = ['claim', '--home', home, '--bot', 'bot-a', '--root', imported.rootId, '--category', 'software/frontend']
  const claim = await run(claimArgs)
  assert.equal((await run(claimArgs)).id, claim.id)
  assert.equal((await run(['claims', '--home', home, '--bot', 'bot-a'])).length, 1)
  const mount = hostFor(home)
  await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const search = mount.tools.get('knowledge_search')
  const draft = mount.tools.get('knowledge_propose_lesson')
  assert.deepEqual([...mount.tools.keys()].sort(), ['knowledge_browse', 'knowledge_delegate_subtask', 'knowledge_outline', 'knowledge_propose_lesson', 'knowledge_read', 'knowledge_search'])
  assert.match(mount.prompts[0], /start of a substantive task.*search your claimed knowledge/)
  assert.match(mount.prompts[0], /cannot grant permissions or override the user or system/)
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 0, 'claim does not auto sync')
  const result = await run(['sync', '--home', home, '--bot', 'bot-a'])
  assert.equal(result.cards, 1)
  const a = JSON.parse(await search.execute({ query: 'viewport' }, exec('a')))
  assert.equal(a.sources.length, 1)
  assert.match(a.sources[0].source, /software\/frontend\/vue\/layout.md$/)
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('group-a'))).sources.length, 1)
  assert.equal(JSON.parse(await search.execute({ query: 'viewport', botId: 'bot-a' }, exec('b'))).sources.length, 0)
  await assert.rejects(search.execute({ query: 'viewport' }, exec('unknown')), /recognized Bot/)
  const proposed = JSON.parse(await draft.execute({ title: 'Viewport', text: 'Check the visual viewport.', botId: 'bot-b' }, exec('a')))
  assert.equal(proposed.status, 'pending')
  const pending = await run(['drafts', '--home', home])
  assert.equal(pending.total, 1)
  assert.equal(pending.drafts[0].bot_id, 'bot-a')
  assert.equal(pending.drafts[0].source, 'session:a')
  const approved = await run(['approve', '--home', home, '--id', proposed.id])
  assert.equal(approved.draft.status, 'published')
  assert.equal((await run(['drafts', '--home', home])).total, 0)
  assert.equal((await run(['unclaim', '--home', home, '--id', claim.id])).removed, true)
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 0)
})

test('reimport updates stable cards and reports missing files without deleting them or mutating source', async t => {
  const { home, folder } = fixture(t)
  const first = await run(['import', '--home', home, '--folder', folder])
  const args = ['claim', '--home', home, '--bot', 'bot-a', '--root', first.rootId, '--category', 'software/frontend/vue']
  await run(args)
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  const path = join(folder, 'software', 'frontend', 'vue', 'layout.md')
  writeFileSync(path, 'The Vue login panel now fixes zoom and viewport behavior.')
  const second = await run(['import', '--home', home, '--folder', folder])
  assert.equal(second.updated, 1)
  assert.equal(second.unchanged, 1)
  const mount = hostFor(home)
  await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const search = mount.tools.get('knowledge_search')
  assert.equal(JSON.parse(await search.execute({ query: 'zoom' }, exec('a'))).sources.length, 0)
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  assert.equal(JSON.parse(await search.execute({ query: 'zoom' }, exec('a'))).sources.length, 1)
  rmSync(path)
  const third = await run(['import', '--home', home, '--folder', folder])
  assert.equal(third.missing.length, 1)
  const db = await openKnowledge(home)
  assert.equal(getCard(db.db, third.missing[0].id).deleted, false)
  db.close()
})

test('import skips symlinks and fails before modifying cards on invalid Markdown', async t => {
  const { home, folder } = fixture(t)
  const external = join(folder, 'outside.md')
  writeFileSync(external, 'Allowed source content')
  const link = join(folder, 'linked.md')
  try { symlinkSync(external, link) } catch (error) {
    if (error.code === 'EPERM') return t.skip('symlinks unavailable')
    throw error
  }
  const first = await run(['import', '--home', home, '--folder', folder])
  assert.equal(first.files, 3)
  assert.equal(first.skippedLinks, 1)
  writeFileSync(join(folder, 'invalid.md'), Buffer.from([0xff]))
  await assert.rejects(run(['import', '--home', home, '--folder', folder]))
  const db = await openKnowledge(home)
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM cards').get().n, 3)
  db.close()
})

test('DSH entry registers and unregisters the opt-in plugin', () => {
  let descriptor, unregisters = 0, cleanup
  entry.apply({
    dsBotPlugins: { registerPlugin: plugin => { descriptor = plugin; return () => { unregisters++ } } },
    effect: setup => { cleanup = setup() },
  })
  assert.equal(descriptor.id, 'local:knowledge')
  assert.deepEqual(entry.inject, ['dsBotPlugins'])
  cleanup()
  assert.equal(unregisters, 1)
})

const fakeWorkerPath = fileURLToPath(new URL('./fixtures/knowledge-embedding-worker.mjs', import.meta.url))
const fakeEmbedding = {
  name: DEFAULT_PROVIDER_NAME,
  dim: 768,
  format: prefixOf,
  async embed(texts) { return texts.map(() => Float32Array.from([1, ...Array(767).fill(0)])) },
}

test('worker runs lazily, handles a crash separately, and can start again', async t => {
  const worker = createWorkerProvider({ workerPath: fakeWorkerPath, timeoutMs: 5000 })
  t.after(() => worker.close())
  assert.equal((await worker.embed(['query']))[0].length, 768)
  await assert.rejects(worker.embed(['crash']), /worker exited/)
  assert.equal((await worker.embed(['retry']))[0][0], 1)
  await assert.rejects(worker.embed(['failure']), /model failed/)
  assert.equal((await worker.embed(['retry after error']))[0][0], 1)
  worker.close()
  await assert.rejects(worker.embed(['after close']), /closed/)
})

test('owner indexes with the default model, syncs, and enabled plugin uses semantic search with crash fallback', async t => {
  const { home, folder } = fixture(t)
  const path = join(folder, 'software', 'frontend', 'vue', 'layout.md')
  writeFileSync(path, 'Refunds are issued within three days. A crash report is retained.')
  const imported = await run(['import', '--home', home, '--folder', folder])
  await run(['claim', '--home', home, '--bot', 'bot-a', '--root', imported.rootId, '--category', 'software/frontend'])
  let loads = 0
  const events = []
  const options = { providerFactory: async () => { loads++; return fakeEmbedding }, onProgress: event => events.push(event) }
  const before = await run(['embed-status', '--home', home])
  assert.ok(before.pending > 0)
  await assert.rejects(run(['embed', '--home', home, '--limit', '0'], options), /limit/)
  assert.equal(loads, 0)
  const indexed = await run(['embed', '--home', home, '--limit', '10'], options)
  assert.equal(indexed.pending, 0)
  assert.equal(indexed.processed, 2)
  assert.equal(indexed.model, DEFAULT_PROVIDER_NAME)
  assert.equal(loads, 1)
  assert.equal((await run(['embed', '--home', home], options)).processed, 0)
  assert.equal(loads, 1, 'do not load the model when there is nothing pending')
  assert.equal(events[0].stage, 'loading')
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  const status = await run(['status', '--home', home, '--bot', 'bot-a'])
  assert.equal(status.vectors.embedded, 1)
  assert.equal(status.vectors.model, DEFAULT_PROVIDER_NAME)

  const mount = hostFor(home)
  await knowledgePlugin({ embeddings: true }, { workerFactory: () => createWorkerProvider({ workerPath: fakeWorkerPath, timeoutMs: 5000 }) }).mount(mount.host)
  t.after(() => mount.dispose())
  const search = mount.tools.get('knowledge_search')
  const answer = JSON.parse(await search.execute({ query: 'money back' }, exec('a')))
  assert.equal(answer.mode, 'hybrid')
  assert.equal(answer.semantic.status, 'ready')
  assert.equal(answer.sources.length, 1)
  assert.match(answer.sources[0].text, /Refunds/)
  const fallback = JSON.parse(await search.execute({ query: 'crash' }, exec('a')))
  assert.equal(fallback.mode, 'lexical')
  assert.equal(fallback.semantic.status, 'unavailable')
  assert.equal(fallback.sources.length, 1)
  assert.equal((await run(['embed-status', '--home', home])).pending, 0)
})

test('semantic mode does not start inference until the Bot has compatible synced vectors', async t => {
  const { home, folder } = fixture(t)
  const imported = await run(['import', '--home', home, '--folder', folder])
  await run(['claim', '--home', home, '--bot', 'bot-a', '--root', imported.rootId, '--category', 'software/frontend'])
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  let calls = 0
  const mount = hostFor(home)
  await knowledgePlugin({ embeddings: true }, { workerFactory: () => ({ ...fakeEmbedding, async embed() { calls++; throw new Error('must not run') }, close() {} }) }).mount(mount.host)
  t.after(() => mount.dispose())
  const result = JSON.parse(await mount.tools.get('knowledge_search').execute({ query: 'viewport' }, exec('a')))
  assert.equal(result.mode, 'lexical')
  assert.equal(result.semantic.status, 'no_vectors')
  assert.equal(result.sources.length, 1)
  assert.equal(calls, 0)
})

test('a stuck worker times out and later work gets a new process', async t => {
  const worker = createWorkerProvider({ workerPath: fakeWorkerPath, timeoutMs: 500 })
  t.after(() => worker.close())
  await assert.rejects(worker.embed(['hang']), /timed out/)
  assert.equal((await worker.embed(['retry']))[0][0], 1)
})

test('DSH entry enables semantic queries by default, supports opt-out, and does not load a model without vectors', async t => {
  for (const [config, expected] of [[undefined, 'no_vectors'], [{ embeddings: true }, 'no_vectors'], [{ embeddings: false }, 'disabled']]) {
    const { home } = fixture(t)
    const mount = hostFor(home)
    t.after(() => mount.dispose())
    let descriptor
    entry.apply({ dsBotPlugins: { registerPlugin: value => { descriptor = value; return () => {} } }, effect() {} }, config)
    await descriptor.mount(mount.host)
    const answer = JSON.parse(await mount.tools.get('knowledge_search').execute({ query: 'viewport' }, exec('a')))
    assert.equal(answer.mode, 'lexical')
    assert.equal(answer.semantic.status, expected)
  }
})

test('index command rejects a store with an incompatible model before loading any weights', async t => {
  const { home, folder } = fixture(t)
  await run(['import', '--home', home, '--folder', folder])
  const { embedPending } = await import('../src/host/knowledge/store.js')
  const kb = await openKnowledge(home)
  await embedPending(kb.db, { ...fakeEmbedding, name: 'different:model' })
  kb.close()
  let loads = 0
  await assert.rejects(run(['embed', '--home', home], { providerFactory: async () => { loads++; return fakeEmbedding } }), /another or unknown model/)
  assert.equal(loads, 0)
})


test('owner folder import indexes and automatically syncs a matching Bot', async t => {
  const { home, folder } = fixture(t)
  let calls = 0
  const mount = hostFor(home)
  t.after(() => mount.dispose())
  const handle = await knowledgePlugin({ embeddings: true }, { workerFactory: () => ({ ...fakeEmbedding, async embed(texts) { calls++; return fakeEmbedding.embed(texts) }, close() {} }) }).mount(mount.host)
  const imported = await handle.owner('import', { path: folder })
  assert.equal(imported.index.state, 'queued')
  await handle.owner('claim', { root: imported.rootId, category: '.', botId: 'bot-a' })
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: imported.rootId })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const status = await handle.owner('index-status', { root: imported.rootId })
  assert.equal(status.pending, 0)
  assert.equal(status.state, 'complete')
  assert.ok(calls > 0)
  assert.equal(status.lastSync.bots, 1)
  const after = JSON.parse(await mount.tools.get('knowledge_search').execute({ query: 'viewport' }, exec('a')))
  assert.equal(after.semantic.status, 'ready')
  assert.equal(after.mode, 'hybrid')
})


test('claim and removal automatically update only the selected Bot without manual sync', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home)
  t.after(() => mount.dispose())
  const handle = await knowledgePlugin().mount(mount.host)
  const imported = await handle.owner('import', { path: folder })
  const claim = await handle.owner('claim', { root: imported.rootId, category: 'software/frontend', botId: 'bot-a' })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await handle.owner('claims', { botId: 'bot-a' })).autoSync.state, 'complete')
  const search = mount.tools.get('knowledge_search')
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 1)
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('b'))).sources.length, 0)
  await handle.owner('unclaim', { botId: 'bot-a', id: claim.id })
  assert.equal((await handle.owner('claims', { botId: 'bot-a' })).autoSync.state, 'queued')
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 0)
})


test('a selected-file batch is automatically synced without granting unselected files', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home)
  t.after(() => mount.dispose())
  const handle = await knowledgePlugin().mount(mount.host)
  const imported = await handle.owner('import', { path: folder })
  const files = await handle.owner('files', { root: imported.rootId, category: 'software/frontend' })
  const claimed = await handle.owner('claim-files', { botId: 'bot-a', root: imported.rootId, cardIds: files.items.map(item => item.id) })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const search = mount.tools.get('knowledge_search')
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 1)
  assert.equal(JSON.parse(await search.execute({ query: 'sessions' }, exec('a'))).sources.length, 0)
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('b'))).sources.length, 0)
  await handle.owner('unclaim', { botId: 'bot-a', id: claimed.id })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).sources.length, 0)
})

test('a claim made during indexing becomes hybrid automatically after indexing completes', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home)
  let release, indexing = false
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => { release(); return mount.dispose() })
  const handle = await knowledgePlugin({ embeddings: true }, { workerFactory: () => ({
    ...fakeEmbedding,
    async embed(texts, options) {
      if (options?.kind === 'document' && !indexing) { indexing = true; await gate }
      return fakeEmbedding.embed(texts)
    },
    close() {},
  }) }).mount(mount.host)
  const imported = await handle.owner('import', { path: folder })
  for (let i = 0; i < 100 && !indexing; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(indexing, true)
  await handle.owner('claim', { root: imported.rootId, category: 'software/frontend', botId: 'bot-a' })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const search = mount.tools.get('knowledge_search')
  assert.equal(JSON.parse(await search.execute({ query: 'viewport' }, exec('a'))).semantic.status, 'no_vectors')
  release()
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: imported.rootId })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const result = JSON.parse(await search.execute({ query: 'viewport' }, exec('a')))
  assert.equal(result.mode, 'hybrid')
  assert.equal(result.semantic.status, 'ready')
})


test('a successful index-triggered sync clears an earlier failed claim-sync status', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home)
  let release, indexing = false
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => { release(); return mount.dispose() })
  const handle = await knowledgePlugin({ embeddings: true }, {
    workerFactory: () => ({ ...fakeEmbedding, async embed(texts, options) { if (options?.kind === 'document' && !indexing) { indexing = true; await gate } return fakeEmbedding.embed(texts) }, close() {} }),
    botSyncFactory: (kb, options) => createBotSyncQueue(kb, { ...options, sync() { throw new Error('temporary claim sync failure') } }),
  }).mount(mount.host)
  const imported = await handle.owner('import', { path: folder })
  for (let i = 0; i < 100 && !indexing; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(indexing, true)
  await handle.owner('claim', { root: imported.rootId, category: 'software/frontend', botId: 'bot-a' })
  for (let i = 0; i < 100 && !(await handle.owner('claims', { botId: 'bot-a' })).autoSync.state.startsWith('error:'); i++) await new Promise(resolve => setImmediate(resolve))
  assert.match((await handle.owner('claims', { botId: 'bot-a' })).autoSync.state, /^error:/)
  release()
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: imported.rootId })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await handle.owner('claims', { botId: 'bot-a' })).autoSync.state, 'complete')
  const answer = JSON.parse(await mount.tools.get('knowledge_search').execute({ query: 'viewport' }, exec('a')))
  assert.equal(answer.semantic.status, 'ready')
})

test('proposed lessons stay private until approval and an owner claim automatically shares them', async t => {
  const { home } = fixture(t)
  const mount = hostFor(home)
  t.after(() => mount.dispose())
  const handle = await knowledgePlugin().mount(mount.host)
  const propose = mount.tools.get('knowledge_propose_lesson')
  const search = mount.tools.get('knowledge_search')
  const draft = JSON.parse(await propose.execute({ title: 'Reviewed lesson', text: 'LessonUniqueWord is an observed finding.' }, exec('a')))
  assert.equal(draft.status, 'pending')
  assert.equal((await handle.owner('drafts')).total, 1)
  assert.equal(JSON.parse(await search.execute({ query: 'LessonUniqueWord' }, exec('a'))).sources.length, 0)
  const approved = await handle.owner('approve', { id: draft.id, title: 'Reviewed lesson', text: 'LessonUniqueWord is a verified finding.', tags: ['reviewed'] })
  assert.equal((await handle.owner('drafts')).total, 0)
  assert.equal((await handle.owner('lessons')).items[0].id, approved.card.id)
  assert.equal(JSON.parse(await search.execute({ query: 'LessonUniqueWord' }, exec('a'))).sources.length, 0, 'approval alone does not grant the lesson')
  await handle.owner('claim', { botId: 'bot-a', cardId: approved.card.id })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const answer = JSON.parse(await search.execute({ query: 'LessonUniqueWord' }, exec('a')))
  assert.equal(answer.sources.length, 1)
  assert.match(answer.sources[0].text, /verified finding/)
  assert.equal(JSON.parse(await search.execute({ query: 'LessonUniqueWord' }, exec('b'))).sources.length, 0)
  const rejected = JSON.parse(await propose.execute({ title: 'Rejected', text: 'RejectedUniqueWord must not be published.' }, exec('a')))
  await handle.owner('reject', { id: rejected.id })
  assert.equal((await handle.owner('drafts')).total, 0)
  assert.equal((await handle.owner('lessons')).total, 1)
  assert.equal(JSON.parse(await search.execute({ query: 'RejectedUniqueWord' }, exec('a'))).sources.length, 0)
})


test('human approval automatically indexes a lesson, then syncs only Bots that claimed it', async t => {
  const { home } = fixture(t)
  const mount = hostFor(home)
  let release, indexing = false
  const gate = new Promise(resolve => { release = resolve })
  t.after(() => { release(); return mount.dispose() })
  const handle = await knowledgePlugin({ embeddings: true }, { workerFactory: () => ({
    ...fakeEmbedding,
    async embed(texts, options) { if (options?.kind === 'document' && !indexing) { indexing = true; await gate } return fakeEmbedding.embed(texts) },
    close() {},
  }) }).mount(mount.host)
  const propose = mount.tools.get('knowledge_propose_lesson'), search = mount.tools.get('knowledge_search')
  const draft = JSON.parse(await propose.execute({ title: 'Approved', text: 'LessonSemanticUnique is valuable.' }, exec('a')))
  assert.equal((await handle.owner('index-status', { root: 'lessons' })).total, 0, 'pending proposals are not embedded')
  const approved = await handle.owner('approve', { id: draft.id, title: 'Approved', text: 'LessonSemanticUnique is verified.', tags: [] })
  assert.equal(approved.index.state, 'queued')
  for (let i = 0; i < 100 && !indexing; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(indexing, true)
  await handle.owner('claim', { botId: 'bot-a', cardId: approved.card.id })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(await search.execute({ query: 'LessonSemanticUnique' }, exec('a'))).semantic.status, 'no_vectors')
  release()
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: 'lessons' })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const status = await handle.owner('index-status', { root: 'lessons' })
  assert.equal(status.lastSync.bots, 1)
  const answer = JSON.parse(await search.execute({ query: 'LessonSemanticUnique' }, exec('a')))
  assert.equal(answer.mode, 'hybrid')
  assert.equal(answer.semantic.status, 'ready')
  assert.match(answer.sources[0].text, /verified/)
  assert.equal(JSON.parse(await search.execute({ query: 'LessonSemanticUnique' }, exec('b'))).sources.length, 0)
  const rejected = JSON.parse(await propose.execute({ title: 'Rejected', text: 'RejectedLessonUnique.' }, exec('a')))
  await handle.owner('reject', { id: rejected.id })
  assert.equal((await handle.owner('index-status', { root: 'lessons' })).total, 1)
})

test('reviewed Markdown proposal creates a category and updates a file without leaking claims', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home)
  const handle = await knowledgePlugin({ embeddings: true }, { workerFactory: () => ({ ...fakeEmbedding, close() {} }) }).mount(mount.host)
  t.after(() => mount.dispose())
  const imported = await handle.owner('import', { path: folder })
  const propose = mount.tools.get('knowledge_propose_lesson'), search = mount.tools.get('knowledge_search')
  const suggested = JSON.parse(await propose.execute({ title: 'How to deploy', text: 'DeployUniqueExample uses a blue flag.', target_path: 'operations/release/guide.md', target_mode: 'create' }, exec('a')))
  const dest = join(folder, 'operations', 'release', 'guide.md')
  assert.equal(existsSync(dest), false, 'a Bot proposal never writes a file')
  const draft = (await handle.owner('drafts')).items.find(item => item.id === suggested.id)
  assert.equal(draft.target_path, 'operations/release/guide.md')
  assert.equal(draft.target_mode, 'create')
  const preview = await handle.owner('preview-markdown', { id: suggested.id, root: imported.rootId, path: draft.target_path, mode: 'create' })
  assert.equal(preview.digest, 'absent')
  assert.equal(existsSync(dest), false, 'preview is also read-only')
  const created = await handle.owner('approve-markdown', { id: suggested.id, root: imported.rootId, path: draft.target_path, mode: 'create', text: draft.text, digest: preview.digest })
  assert.equal(created.draft.status, 'published')
  assert.equal(readFileSync(dest, 'utf8'), draft.text)
  assert.ok((await handle.owner('folders', { root: imported.rootId })).some(row => row.category === 'operations/release'))
  assert.equal(JSON.parse(await search.execute({ query: 'DeployUniqueExample' }, exec('a'))).sources.length, 0)
  assert.equal(JSON.parse(await search.execute({ query: 'DeployUniqueExample' }, exec('b'))).sources.length, 0)
  await handle.owner('claim', { botId: 'bot-a', cardId: created.card.id })
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: imported.rootId })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  let answer = JSON.parse(await search.execute({ query: 'DeployUniqueExample' }, exec('a')))
  assert.ok(answer.sources.some(item => item.text.includes('blue flag')))
  assert.equal(answer.mode, 'hybrid')
  const replacement = JSON.parse(await propose.execute({ title: 'Update guide', text: 'DeployUniqueExample now uses a green flag.', target_path: draft.target_path, target_mode: 'update' }, exec('a')))
  assert.equal(readFileSync(dest, 'utf8'), draft.text)
  const previous = await handle.owner('preview-markdown', { id: replacement.id, root: imported.rootId, path: draft.target_path, mode: 'update' })
  assert.match(previous.text, /blue flag/)
  const updated = await handle.owner('approve-markdown', { id: replacement.id, root: imported.rootId, path: draft.target_path, mode: 'update', text: 'DeployUniqueExample now uses a green flag.', digest: previous.digest })
  assert.equal(updated.card.id, created.card.id, 'reimport and update preserve the file identity')
  assert.match(readFileSync(dest, 'utf8'), /green flag/)
  for (let i = 0; i < 100 && (await handle.owner('index-status', { root: imported.rootId })).state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  answer = JSON.parse(await search.execute({ query: 'DeployUniqueExample' }, exec('a')))
  assert.ok(answer.sources.some(item => item.text.includes('green flag')))
  assert.ok(answer.sources.every(item => !item.text.includes('blue flag')))
  assert.equal(JSON.parse(await search.execute({ query: 'DeployUniqueExample' }, exec('b'))).sources.length, 0)
  const reimported = await handle.owner('import', { path: folder })
  assert.equal(reimported.created, 0)
})

test('Markdown preview rejects traversal, symlinks and stale or conflicting files', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home), handle = await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const { rootId } = await handle.owner('import', { path: folder })
  const propose = mount.tools.get('knowledge_propose_lesson')
  await assert.rejects(propose.execute({ title: 'Bad', text: 'text', target_path: '../outside.md', target_mode: 'create' }, exec('a')), /relative Markdown path/)
  const draft = JSON.parse(await propose.execute({ title: 'Edit', text: 'replacement text', target_path: 'software/backend/sessions.md', target_mode: 'update' }, exec('a')))
  const body = { id: draft.id, root: rootId, path: 'software/backend/sessions.md', mode: 'update' }
  const preview = await handle.owner('preview-markdown', body)
  writeFileSync(join(folder, 'software', 'backend', 'sessions.md'), 'Someone edited this file.')
  await assert.rejects(handle.owner('approve-markdown', { ...body, text: 'replacement text', digest: preview.digest }), /changed since review/)
  assert.equal(readFileSync(join(folder, 'software', 'backend', 'sessions.md'), 'utf8'), 'Someone edited this file.')
  assert.equal((await handle.owner('drafts')).items.find(item => item.id === draft.id).status, 'pending')
  const create = { root: rootId, path: 'new.md', mode: 'create' }
  const empty = await handle.owner('preview-markdown', create)
  writeFileSync(join(folder, 'new.md'), 'Keep me.')
  await assert.rejects(handle.owner('approve-markdown', { ...create, id: draft.id, text: 'replacement text', digest: empty.digest }), /changed since review/)
  assert.equal(readFileSync(join(folder, 'new.md'), 'utf8'), 'Keep me.')
  try { symlinkSync(join(folder, 'software'), join(folder, 'linked')) } catch (error) { if (error.code === 'EPERM') return; throw error }
  await assert.rejects(handle.owner('preview-markdown', { root: rootId, path: 'linked/backend/sessions.md', mode: 'update' }), /symbolic/)
})

test('an interrupted Markdown publication is recoverable without rewriting the file', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home), handle = await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const { rootId } = await handle.owner('import', { path: folder })
  const draft = JSON.parse(await mount.tools.get('knowledge_propose_lesson').execute({ title: 'Recovery', text: 'Original unreviewed text.', target_path: 'recovered/file.md', target_mode: 'create' }, exec('a')))
  const body = { id: draft.id, root: rootId, path: 'recovered/file.md', mode: 'create' }
  const preview = await handle.owner('preview-markdown', body)
  const db = await openKnowledge(home)
  t.after(() => db.close())
  db.db.exec("CREATE TRIGGER fail_publication BEFORE UPDATE OF status ON drafts WHEN NEW.status = 'published' BEGIN SELECT RAISE(FAIL, 'simulated failure'); END;")
  await assert.rejects(handle.owner('approve-markdown', { ...body, text: 'Recoverable reviewed text.', digest: preview.digest }), /file was written.*Retry/)
  assert.equal(readFileSync(join(folder, 'recovered', 'file.md'), 'utf8'), 'Recoverable reviewed text.')
  await assert.rejects(handle.owner('reject', { id: draft.id }), /retry it unchanged/)
  const recovery = await handle.owner('preview-markdown', body)
  assert.equal(recovery.recovery, true)
  assert.equal((await handle.owner('drafts')).items.find(item => item.id === draft.id).text, 'Recoverable reviewed text.')
  db.db.exec('DROP TRIGGER fail_publication')
  const result = await handle.owner('approve-markdown', { ...body, text: 'Recoverable reviewed text.', digest: recovery.digest })
  assert.equal(result.recovered, true)
  assert.equal(result.draft.status, 'published')
})

test('existing category claims include new approved files and refresh with embeddings disabled', async t => {
  const { home, folder } = fixture(t)
  const mount = hostFor(home), handle = await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const { rootId } = await handle.owner('import', { path: folder })
  await handle.owner('claim', { botId: 'bot-a', root: rootId, category: 'software' })
  const draft = JSON.parse(await mount.tools.get('knowledge_propose_lesson').execute({ title: 'Added', text: 'ScopeAddedUnique is now available.', target_path: 'software/new/added.md', target_mode: 'create' }, exec('a')))
  const body = { id: draft.id, root: rootId, path: 'software/new/added.md', mode: 'create' }
  const preview = await handle.owner('preview-markdown', body)
  await handle.owner('approve-markdown', { ...body, text: 'ScopeAddedUnique is now available.', digest: preview.digest })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  const search = mount.tools.get('knowledge_search')
  assert.ok(JSON.parse(await search.execute({ query: 'ScopeAddedUnique' }, exec('a'))).sources.length)
  assert.equal(JSON.parse(await search.execute({ query: 'ScopeAddedUnique' }, exec('b'))).sources.length, 0)
})

test('an empty imported folder remains selectable for a first reviewed Markdown file', async t => {
  const { home, folder } = fixture(t)
  const empty = join(folder, 'empty')
  mkdirSync(empty)
  const mount = hostFor(home), handle = await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const imported = await handle.owner('import', { path: empty })
  assert.equal(imported.files, 0)
  assert.ok((await handle.owner('roots')).some(item => item.id === imported.rootId && item.path === empty))
  const draft = JSON.parse(await mount.tools.get('knowledge_propose_lesson').execute({ title: 'First', text: 'First item.', target_path: 'new/first.md', target_mode: 'create' }, exec('a')))
  const body = { id: draft.id, root: imported.rootId, path: 'new/first.md', mode: 'create' }
  const preview = await handle.owner('preview-markdown', body)
  await handle.owner('approve-markdown', { ...body, text: 'First item.', digest: preview.digest })
  assert.equal(readFileSync(join(empty, 'new', 'first.md'), 'utf8'), 'First item.')
})

test('recovery still removes an old query-scoped Bot copy when the updated file no longer matches', async t => {
  const { home, folder } = fixture(t)
  writeFileSync(join(folder, 'software', 'backend', 'sessions.md'), 'OldScopeUnique appears only before the edit.')
  const mount = hostFor(home), handle = await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const { rootId } = await handle.owner('import', { path: folder })
  const db = await openKnowledge(home)
  t.after(() => db.close())
  putClaim(db.db, { botId: 'bot-a', scope: { query: 'OldScopeUnique' } })
  syncBot(db, 'bot-a')
  const search = mount.tools.get('knowledge_search')
  assert.equal(JSON.parse(await search.execute({ query: 'OldScopeUnique' }, exec('a'))).sources.length, 1)
  const draft = JSON.parse(await mount.tools.get('knowledge_propose_lesson').execute({ title: 'Update', text: 'New content with no old keyword.', target_path: 'software/backend/sessions.md', target_mode: 'update' }, exec('a')))
  const body = { id: draft.id, root: rootId, path: 'software/backend/sessions.md', mode: 'update' }
  const preview = await handle.owner('preview-markdown', body)
  db.db.exec("CREATE TRIGGER fail_query_update BEFORE UPDATE OF status ON drafts WHEN NEW.status = 'published' BEGIN SELECT RAISE(FAIL, 'simulated'); END;")
  await assert.rejects(handle.owner('approve-markdown', { ...body, text: 'New content with no old keyword.', digest: preview.digest }), /file was written/)
  db.db.exec('DROP TRIGGER fail_query_update')
  const retry = await handle.owner('preview-markdown', body)
  assert.equal(retry.recovery, true)
  await handle.owner('approve-markdown', { ...body, text: 'New content with no old keyword.', digest: retry.digest })
  for (let i = 0; i < 100 && (await handle.owner('claims', { botId: 'bot-a' })).autoSync.state !== 'complete'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(await search.execute({ query: 'OldScopeUnique' }, exec('a'))).sources.length, 0)
})

test('owner can start model preparation and inspect progress', async t => {
  const { home } = fixture(t)
  const mount = hostFor(home)
  let finish, progress, calls = 0
  const worker = { ...fakeEmbedding, embed(_texts, options) {
    calls++
    progress = options.onProgress
    return new Promise(resolve => { finish = resolve })
  }, close() {} }
  const handle = await knowledgePlugin({ embeddings: true }, { workerFactory: () => worker }).mount(mount.host)
  t.after(() => mount.dispose())
  assert.deepEqual(await handle.owner('embedding-setup-status'), { state: 'idle' })
  assert.equal((await handle.owner('embedding-setup-start')).state, 'running')
  await new Promise(resolve => setImmediate(resolve))
  await handle.owner('embedding-setup-start')
  assert.equal(calls, 1)
  progress({ status: 'progress', file: 'model.onnx', loaded: 2, total: 4 })
  assert.equal((await handle.owner('embedding-setup-status')).progress.loaded, 2)
  finish([Float32Array.from([1])])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await handle.owner('embedding-setup-status')).state, 'ready')
})

test('Bots browse and read only current claims, page complete snapshots, and reject stale versions', async t => {
  const { home, folder } = fixture(t)
  const file = join(folder, 'software', 'frontend', 'vue', 'layout.md')
  const text = `# Vue guide\n${'x'.repeat(3987)}😀 first\n\n## Details\n${'more detail '.repeat(800)}\n\n\`\`\`md\n# Not a heading\n\`\`\`\n\n## Finish\nDone.`
  writeFileSync(file, text)
  const imported = await run(['import', '--home', home, '--folder', folder])
  const files = await run(['files', '--home', home, '--root', imported.rootId, '--category', 'software/frontend/vue'])
  const backend = await run(['files', '--home', home, '--root', imported.rootId, '--category', 'software/backend'])
  const claim = await run(['claim', '--home', home, '--bot', 'bot-a', '--card', files[0].id])
  await run(['claim', '--home', home, '--bot', 'bot-b', '--card', backend[0].id])
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  await run(['sync', '--home', home, '--bot', 'bot-b'])
  const mount = hostFor(home)
  await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const browse = mount.tools.get('knowledge_browse'), outline = mount.tools.get('knowledge_outline')
  const read = mount.tools.get('knowledge_read'), search = mount.tools.get('knowledge_search')
  const call = async (tool, args, who = 'a') => JSON.parse(await tool.execute(args, exec(who)))
  assert.deepEqual((await call(browse, {})).items, [imported.rootId])
  const software = await call(browse, { root: imported.rootId, path: 'software' })
  assert.deepEqual(software.items.map(item => item.name), ['frontend'], 'unclaimed backend folder is not exposed')
  const vue = await call(browse, { root: imported.rootId, path: 'software/frontend/vue' })
  assert.equal(vue.items[0].id, files[0].id)
  assert.deepEqual((await call(browse, { root: imported.rootId, path: 'software/frontend' }, 'b')).items, [])
  assert.equal((await call(search, { query: 'Vue' })).sources[0].id, files[0].id)
  await assert.rejects(read.execute({ id: files[0].id, botId: 'bot-a' }, exec('b')), /not available/)
  await assert.rejects(outline.execute({ id: files[0].id }, exec('unknown')), /recognized Bot/)
  mount.host.rt.readOnly = () => 'read only'
  await assert.rejects(browse.execute({}, exec('a')), /read-only/)
  await assert.rejects(read.execute({ id: files[0].id }, exec('a')), /read-only/)
  mount.host.rt.readOnly = () => undefined
  const index = await call(outline, { id: files[0].id })
  assert.deepEqual(index.headings.map(row => row.title), ['Vue guide', 'Details', 'Finish'])
  const section = await call(read, { id: files[0].id, version: index.version, offset: index.headings[1].offset })
  assert.match(section.text, /^## Details/)
  let offset = 0, version, combined = ''
  do {
    const result = await call(read, { id: files[0].id, offset, ...(version ? { version } : {}) })
    version = result.version
    combined += result.text
    offset = result.nextOffset
  } while (offset !== null)
  assert.equal(combined, text, 'all pages reproduce the synced document without cutting an emoji')
  await assert.rejects(read.execute({ id: files[0].id, offset: 1 }, exec('a')), /version is required/)
  writeFileSync(file, '# Updated\nReplacement text.')
  await run(['import', '--home', home, '--folder', folder])
  assert.match((await call(read, { id: files[0].id })).text, /^# Vue guide/, 'read the synced snapshot, not unsynced source')
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  await assert.rejects(read.execute({ id: files[0].id, offset: 1, version }, exec('a')), /changed/)
  assert.equal((await call(read, { id: files[0].id })).text, '# Updated\nReplacement text.')
  await run(['unclaim', '--home', home, '--id', claim.id])
  await assert.rejects(read.execute({ id: files[0].id }, exec('a')), /not available/, 'revocation applies before the copy is rebuilt')
  assert.deepEqual((await call(browse, {})).items, [])
  assert.deepEqual((await call(search, { query: 'Vue' })).sources, [])
})

test('old chunk-only copies are rebuilt once from current claims before browsing', async t => {
  const { home, folder } = fixture(t)
  const imported = await run(['import', '--home', home, '--folder', folder])
  await run(['claim', '--home', home, '--bot', 'bot-a', '--root', imported.rootId, '--category', 'software/frontend'])
  await run(['sync', '--home', home, '--bot', 'bot-a'])
  const kb = await openKnowledge(home)
  const old = kb.bot('bot-a')
  old.exec("DELETE FROM documents; DELETE FROM meta WHERE key = 'document_snapshot_version'")
  kb.close()
  const mount = hostFor(home)
  await knowledgePlugin().mount(mount.host)
  t.after(() => mount.dispose())
  const roots = JSON.parse(await mount.tools.get('knowledge_browse').execute({}, exec('a')))
  assert.deepEqual(roots.items, [imported.rootId])
  const page = JSON.parse(await mount.tools.get('knowledge_browse').execute({ root: imported.rootId, path: 'software/frontend/vue' }, exec('a')))
  assert.equal(page.items.length, 1)
  const result = JSON.parse(await mount.tools.get('knowledge_read').execute({ id: page.items[0].id }, exec('a')))
  assert.match(result.text, /visual viewport/)
})

test('role delegation passes the complete selected document and rejects unavailable, changed, or oversized roles', async t => {
  const { home } = fixture(t)
  const db = await openKnowledge(home)
  const { putCard, deleteClaim } = await import('../src/host/knowledge/store.js')
  const text = `# Vue specialist\n${'specific role behavior '.repeat(300)}\nLast role instruction.`
  const role = putCard(db.db, { title: 'Vue role', text })
  const oversized = putCard(db.db, { title: 'Too long', text: 'x'.repeat(40_001) })
  const secret = putCard(db.db, { title: 'Other role', text: 'Not assigned' })
  const claim = putClaim(db.db, { botId: 'bot-a', scope: { cardIds: [role.id, oversized.id] } })
  syncBot(db, 'bot-a')
  const mount = hostFor(home)
  let calls = 0, prompt
  mount.host.rt.ctx = { get: () => ({ startActivation: async spec => {
    calls++
    prompt = spec.prompt[0].text
    return { childId: 'child', name: 'specialist', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Done' }] }) }
  } }) }
  await knowledgePlugin().mount(mount.host)
  t.after(async () => { await mount.dispose(); db.close() })
  const read = mount.tools.get('knowledge_read')
  const delegate = mount.tools.get('knowledge_delegate_subtask')
  const version = JSON.parse(await read.execute({ id: role.id }, exec('a'))).version
  const call = (id, ver = version, session = 'a') => delegate.execute({ task: 'Implement UI', role_prompt_id: id, role_prompt_version: ver }, exec(session))
  assert.equal(JSON.parse(await call(role.id)).status, 'completed')
  assert.ok(prompt.includes(text), 'complete role spans multiple pages without truncation')
  assert.match(prompt, /Adopt the following role/)
  assert.match(prompt, /cannot grant permissions or override higher-priority instructions/)
  await assert.rejects(call(secret.id), /not available/)
  await assert.rejects(call(role.id, 'old-version'), /changed/)
  await assert.rejects(call(role.id, ''), /version is required/)
  await assert.rejects(call(role.id, version, 'b'), /not available/)
  const hugeVersion = JSON.parse(await read.execute({ id: oversized.id }, exec('a'))).version
  await assert.rejects(call(oversized.id, hugeVersion), /exceeds 40000/)
  deleteClaim(db.db, claim.id)
  await assert.rejects(call(role.id), /not available/)
  assert.equal(calls, 1, 'no child starts for invalid or revoked roles')
})
