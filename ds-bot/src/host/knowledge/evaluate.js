// Isolated, explicitly-labelled retrieval evaluation. It never opens or changes
// an owner's knowledge store. Chunk sizes and overlaps are UTF-16 code units, not model tokens.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { botSearch, embedPending, openKnowledge, putCard, putClaim, syncBot } from './store.js'
import { chunksOf, cjkTokens } from './text.js'

export const DEFAULT_SETTINGS = Object.freeze([
  { size: 1200, overlap: 200 },
  { size: 2400, overlap: 400 },
  { size: 3600, overlap: 600 },
])
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_DATASET_BYTES = 12 * 1024 * 1024
const MAX_CHUNKS = 20_000
const round = n => Math.round(n * 10_000) / 10_000
const measured = start => Math.round(performance.now() - start)
const invalid = message => new Error(`Invalid evaluation dataset: ${message}`)

/** Load labelled local documents. Relative document paths are relative to the JSON file. */
export async function loadEvaluationDataset(file) {
  const filename = resolve(file)
  if ((await stat(filename)).size > MAX_DATASET_BYTES) throw invalid('JSON file is too large')
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(filename)))
  if (!value || !Array.isArray(value.documents) || value.documents.length < 1 || value.documents.length > 200) throw invalid('provide 1–200 documents')
  if (!Array.isArray(value.queries) || value.queries.length < 1 || value.queries.length > 100) throw invalid('provide 1–100 labelled queries')
  const seen = new Set(), documents = []
  let total = 0
  for (const doc of value.documents) {
    if (!doc || typeof doc.id !== 'string' || !doc.id.trim() || doc.id.length > 200 || seen.has(doc.id)) throw invalid('document IDs must be unique, nonempty strings (up to 200 characters)')
    if ((typeof doc.text === 'string') === (typeof doc.path === 'string')) throw invalid(`document ${doc.id} needs exactly one of text or path`)
    let text, title
    if (typeof doc.path === 'string') {
      if (!doc.path.trim() || doc.path.length > 4096) throw invalid(`invalid path for ${doc.id}`)
      const path = resolve(dirname(filename), doc.path)
      if ((await stat(path)).size > MAX_DOCUMENT_BYTES) throw invalid(`document ${doc.id} is too large`)
      text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))
      title = basename(path).replace(/\.md$/i, '')
    } else { text = doc.text; title = doc.id }
    if (!text.trim()) throw invalid(`document ${doc.id} is empty`)
    const bytes = Buffer.byteLength(text)
    if (bytes > MAX_DOCUMENT_BYTES || (total += bytes) > MAX_TOTAL_BYTES) throw invalid('documents exceed the size limit')
    if (doc.title !== undefined && (typeof doc.title !== 'string' || doc.title.length > 200)) throw invalid(`invalid title for ${doc.id}`)
    seen.add(doc.id)
    documents.push({ id: doc.id, title: doc.title?.trim() || title, text })
  }
  const queries = value.queries.map((query, index) => {
    if (!query || typeof query.text !== 'string' || !query.text.trim() || query.text.length > 1000) throw invalid(`query ${index + 1} must contain 1–1000 characters`)
    if (!Array.isArray(query.relevant) || !query.relevant.length || query.relevant.some(id => typeof id !== 'string' || !seen.has(id))) throw invalid(`query ${index + 1} must reference existing relevant document IDs`)
    return { text: query.text.trim(), relevant: [...new Set(query.relevant)] }
  })
  return { documents, queries }
}

export function validateSettings(settings, k) {
  if (!Array.isArray(settings) || settings.length < 1 || settings.length > 5) throw new Error('Choose 1–5 chunk settings')
  if (!Number.isSafeInteger(k) || k < 1 || k > 20) throw new Error('k must be an integer from 1 to 20')
  for (const { size, overlap } of settings) {
    if (!Number.isSafeInteger(size) || size < 200 || size > 8000 || !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= size / 2) throw new Error('Each setting needs size 200–8000 and overlap from 0 to less than half the size')
  }
}

/** Run the actual Bot search pipeline in a temporary store for each configuration. */
export async function evaluateKnowledge(dataset, { provider, settings = DEFAULT_SETTINGS, k = 5, tempRoot = tmpdir(), onProgress } = {}) {
  validateSettings(settings, k)
  if (!provider?.name || typeof provider.embed !== 'function') throw new Error('An embedding provider is required')
  if (!dataset?.documents?.length || !dataset?.queries?.length) throw invalid('documents and queries are required')
  const temp = await mkdtemp(resolve(tempRoot, 'ds-bot-evaluation-'))
  try {
    const reports = []
    for (const setting of settings) {
      onProgress?.({ stage: 'setting', ...setting })
      const kb = await openKnowledge(resolve(temp, `s${reports.length}`))
      try {
        const toExternal = new Map()
        let chunkCount = 0
        const insert = kb.db.prepare('INSERT INTO chunks(card_id, n, text, tokens) VALUES (?, ?, ?, ?)')
        for (const [index, doc] of dataset.documents.entries()) {
          const id = `eval_${index}`
          putCard(kb.db, { id, title: doc.title, kind: 'markdown', source: `eval:${index}`, text: doc.text })
          const chunks = chunksOf(doc.text, setting)
          chunkCount += chunks.length
          if (chunkCount > MAX_CHUNKS) throw new Error(`Evaluation exceeds ${MAX_CHUNKS} chunks; use a smaller dataset`)
          kb.db.prepare('DELETE FROM chunks WHERE card_id = ?').run(id)
          kb.db.exec('BEGIN IMMEDIATE')
          try {
            for (const [n, chunk] of chunks.entries()) insert.run(id, n, chunk, cjkTokens(chunk))
            kb.db.exec('COMMIT')
          } catch (error) { kb.db.exec('ROLLBACK'); throw error }
          toExternal.set(id, doc.id)
        }
        const started = performance.now()
        const indexed = await embedPending(kb.db, provider, { onProgress: progress => onProgress?.({ stage: 'index', ...setting, ...progress }) })
        const indexMs = measured(started)
        putClaim(kb.db, { botId: 'benchmark', scope: { cardIds: [...toExternal.keys()] } })
        syncBot(kb, 'benchmark')
        let hits = 0, recall = 0, reciprocal = 0, omitted = 0, lexicalOnly = 0
        const results = []
        const queryStart = performance.now()
        for (const [index, query] of dataset.queries.entries()) {
          const answer = await botSearch(kb, 'benchmark', { q: query.text, budget: 5000, limit: 40, provider })
          const ranked = [...new Set(answer.picked.map(item => toExternal.get(item.card_id)).filter(Boolean))].slice(0, k)
          const relevant = new Set(query.relevant)
          const count = ranked.filter(id => relevant.has(id)).length
          const first = ranked.findIndex(id => relevant.has(id))
          if (first >= 0) { hits++; reciprocal += 1 / (first + 1) }
          recall += count / relevant.size
          omitted += answer.dropped
          if (answer.mode !== 'hybrid') lexicalOnly++
          results.push({ query: index + 1, returned: ranked, relevantFound: count, relevantTotal: relevant.size, mode: answer.mode })
        }
        const count = dataset.queries.length
        reports.push({ ...setting, chunks: chunkCount, indexed: indexed.processed, indexMs, queryMs: measured(queryStart), hitRate: round(hits / count), meanRecall: round(recall / count), mrr: round(reciprocal / count), meanOmitted: round(omitted / count), lexicalOnly, results })
      } finally { kb.close() }
    }
    return { model: provider.name, k, documents: dataset.documents.length, queries: dataset.queries.length, budget: 5000, reports }
  } finally { await rm(temp, { recursive: true, force: true }) }
}
