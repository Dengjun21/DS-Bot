// Ranking a question against cards and against a Bot's materialized copy.
//
// Two tokenizers, chosen per query: trigram needs three characters, so a
// two-character Chinese question would match nothing; those go to the bigram
// table instead. Everything shorter than that falls back to LIKE.
import { decodeVector } from './embed.js'
import { bigramQuery, phrasesOf } from './text.js'

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const HITS_FACTOR = 5

/** Which index a question should be answered from, and the FTS5 expression. */
export function planQuery(query) {
  const text = String(query ?? '').trim()
  if (!text) return null
  const runs = text.match(CJK_RUN) ?? []
  if (runs.some(run => [...run].length < 3)) {
    const match = bigramQuery(text)
    return match ? { kind: 'bigram', match } : null
  }
  const phrases = phrasesOf(text)
  if (phrases.length > 0) return { kind: 'trigram', match: phrases.join(' OR ') }
  return text.length >= 2 ? { kind: 'like', like: `%${text.toLowerCase()}%` } : null
}

const CARD_COLUMNS = 'k.id, k.title, k.kind, k.text, k.source, k.tags, k.version'
const DOC_COLUMNS = 'd.id, d.card_id, d.claim_id, d.title, d.text, d.source'

function likeSearch(db, sql, plan, limit) {
  return db.prepare(sql).all(plan.like, limit)
}

function ftsSearch(db, sql, plan, limit) {
  return db.prepare(sql).all(plan.match, limit)
}

/** Cards in the central store matching a question. */
export function searchCards(db, query, { limit = 20 } = {}) {
  const plan = planQuery(query)
  if (!plan) return []
  if (plan.kind === 'like') {
    return likeSearch(db, `SELECT ${CARD_COLUMNS} FROM cards k WHERE k.deleted = 0 AND lower(k.title || ' ' || k.text) LIKE ? LIMIT ?`, plan, limit)
  }
  const view = plan.kind === 'bigram' ? 'cards_bi' : 'cards_fts'
  return ftsSearch(db, `SELECT ${CARD_COLUMNS}, bm25(${view}) AS score FROM ${view} JOIN cards k ON k.rowid = ${view}.rowid WHERE k.deleted = 0 AND ${view} MATCH ? ORDER BY score LIMIT ?`, plan, limit)
}

/** Chunks in a Bot's materialized copy matching a question. */
export function searchDocs(db, query, { limit = 20 } = {}) {
  const plan = planQuery(query)
  if (!plan) return []
  if (plan.kind === 'like') {
    return likeSearch(db, `SELECT ${DOC_COLUMNS} FROM docs d WHERE lower(d.title || ' ' || d.text) LIKE ? LIMIT ?`, plan, limit)
  }
  const view = plan.kind === 'bigram' ? 'docs_bi' : 'docs_fts'
  return ftsSearch(db, `SELECT ${DOC_COLUMNS}, bm25(${view}) AS score FROM ${view} JOIN docs d ON d.rowid = ${view}.rowid WHERE ${view} MATCH ? ORDER BY score LIMIT ?`, plan, limit)
}

/**
 * Rank a Bot's copy by cosine similarity.
 *
 * Loading a few thousand blobs per query costs more than the arithmetic does —
 * measured at 135 ms for 10,000 chunks of 768 dimensions — so the copy is held
 * as one flat matrix and rebuilt only when its row count changes. That is ~30 MB
 * resident for 10,000 chunks, and it brings the same query under 20 ms.
 */
function loadMatrix(db) {
  const version = db.prepare('PRAGMA data_version').get().data_version
  const size = db.prepare('SELECT count(*) AS n FROM docs WHERE vector IS NOT NULL').get()?.n ?? 0
  const cached = db.__vectorMatrix
  // data_version changes on commits by another connection, even when row counts match.
  if (cached && cached.size === size && cached.version === version) return cached
  const rows = db.prepare(`SELECT ${DOC_COLUMNS}, d.vector FROM docs d WHERE d.vector IS NOT NULL`).all()
  const dim = rows.length > 0 ? (decodeVector(rows[0].vector)?.length ?? 0) : 0
  const matrix = new Float32Array(rows.length * dim)
  rows.forEach((row, i) => {
    const vector = decodeVector(row.vector)
    if (vector) matrix.set(vector.subarray(0, dim), i * dim)
    row.vector = null
  })
  const built = { size: rows.length, version, dim, rows, matrix, byRow: new Map(rows.map((row, i) => [row.id, i])) }
  db.__vectorMatrix = built
  return built
}

export function vectorSearchDocs(db, vector, { limit = 20 } = {}) {
  if (!vector) return []
  const { rows, matrix, dim } = loadMatrix(db)
  if (rows.length === 0 || dim === 0) return []
  const scores = new Float32Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    let sum = 0
    const base = i * dim
    for (let d = 0; d < dim; d++) sum += vector[d] * matrix[base + d]
    scores[i] = sum
  }
  const order = Array.from({ length: rows.length }, (_, i) => i)
    .filter(i => scores[i] > 0)
    .sort((a, b) => scores[b] - scores[a])
    .slice(0, limit)
  return order.map(i => ({ ...rows[i], score: scores[i] }))
}

/**
 * Fill a character budget with results, best first, skipping chunks of a card
 * that was already used. Returns what fit and how many were left out, so the
 * caller can say "还有 N 条" instead of silently truncating.
 */
export function packBudget(rows, { budget = 1600, perCard = 2 } = {}) {
  const picked = []
  const seen = new Map()
  let chars = 0
  for (const row of rows) {
    const card = row.card_id ?? row.id
    const used = seen.get(card) ?? 0
    if (used >= perCard) continue
    let text = String(row.text ?? '').trim()
    if (!text) continue
    if (chars + text.length > budget) {
      // A budget is a budget: the first hit is trimmed to fit rather than
      // allowed to overrun, and later hits are skipped, not dropped outright.
      const room = budget - chars
      if (picked.length > 0 || room < 200) continue
      text = `${text.slice(0, room - 1).trimEnd()}…`
    }
    seen.set(card, used + 1)
    chars += text.length
    picked.push(text === row.text ? row : { ...row, text })
  }
  return { picked, chars, dropped: rows.length - picked.length }
}

/** A plain-text rendering of packed results, for a prompt block. */
export function renderBlock(rows, dropped = 0) {
  if (rows.length === 0) return ''
  const lines = rows.map((row, i) => `${i + 1}. ${row.title ? `${row.title} — ` : ''}${String(row.text ?? '').trim()}`)
  if (dropped > 0) lines.push(`(+${dropped} more not shown)`)
  return lines.join('\n')
}

export const SEARCH_HITS_FACTOR = HITS_FACTOR
