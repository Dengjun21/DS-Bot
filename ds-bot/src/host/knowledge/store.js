// The knowledge plane, local: one content-addressed store, one read-only copy
// per Bot, and a draft queue a person approves.
//
// Central store: cards (a document, a note, a chat lesson) split into chunks and
// indexed twice — trigram for the long form, bigram for short Chinese questions.
// A Bot's copy: `knowledge/bots/<id>/index.sqlite`, holding only the documents
// and chunks its claims select. The copy is rebuilt from the claims on every sync, so it is
// always a function of the store and never a second source of truth.
//
// Written for one machine. Nothing here needs a network, and nothing here
// assumes the store is local forever: the HTTP surface in api.js is the seam a
// remote plane would slot behind later.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { KnowledgeError } from './errors.js'
import { encodeVector, fuseRRF, inputOf } from './embed.js'
import { packBudget, renderBlock, searchCards, searchDocs, vectorSearchDocs } from './search.js'
import { chunksOf, cjkTokens } from './text.js'

export const SCHEMA_VERSION = 2

export { KnowledgeError } from './errors.js'

// An FTS5 view over `column`, kept in step with `table` by triggers. External
// content, so the text is stored once.
const ftsBlock = (table, view, column, tokenize) => [
  `CREATE VIRTUAL TABLE IF NOT EXISTS ${view} USING fts5(${column}, content='${table}', content_rowid='rowid', tokenize='${tokenize}');`,
  `CREATE TRIGGER IF NOT EXISTS ${view}_ai AFTER INSERT ON ${table} BEGIN INSERT INTO ${view}(rowid, ${column}) VALUES (new.rowid, new.${column}); END;`,
  `CREATE TRIGGER IF NOT EXISTS ${view}_ad AFTER DELETE ON ${table} BEGIN INSERT INTO ${view}(${view}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column}); END;`,
  `CREATE TRIGGER IF NOT EXISTS ${view}_au AFTER UPDATE ON ${table} BEGIN INSERT INTO ${view}(${view}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column}); INSERT INTO ${view}(rowid, ${column}) VALUES (new.rowid, new.${column}); END;`,
].join('\n')

const STORE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS cards(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'note',
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  acl TEXT NOT NULL DEFAULT 'owner',
  version INTEGER NOT NULL DEFAULT 1,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  tokens TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS cards_kind ON cards(kind);
CREATE TABLE IF NOT EXISTS chunks(
  card_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  text TEXT NOT NULL,
  tokens TEXT NOT NULL DEFAULT '',
  vector BLOB,
  PRIMARY KEY (card_id, n)
);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS claims(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '{}',
  mode TEXT NOT NULL DEFAULT 'live',
  created INTEGER NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  cards INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS claims_bot ON claims(bot_id);
CREATE TABLE IF NOT EXISTS drafts(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created INTEGER NOT NULL,
  decided INTEGER NOT NULL DEFAULT 0,
  card_id TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  target_mode TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS drafts_status ON drafts(status);
${ftsBlock('cards', 'cards_fts', 'text', 'trigram')}
${ftsBlock('cards', 'cards_bi', 'tokens', 'unicode61')}
${ftsBlock('chunks', 'chunks_fts', 'text', 'trigram')}
${ftsBlock('chunks', 'chunks_bi', 'tokens', 'unicode61')}
`

const BOT_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS docs(
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  tokens TEXT NOT NULL DEFAULT '',
  vector BLOB
);
CREATE INDEX IF NOT EXISTS docs_card ON docs(card_id);
CREATE TABLE IF NOT EXISTS documents(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recalls(doc_id TEXT NOT NULL, time INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
${ftsBlock('docs', 'docs_fts', 'text', 'trigram')}
${ftsBlock('docs', 'docs_bi', 'tokens', 'unicode61')}
`

const now = () => Date.now()

// Adding a column to an existing database, because a knowledge store is
// upgraded in place and never rebuilt from scratch.
function ensureColumn(db, table, column, type) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column)
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

/** The identity of a piece of knowledge: same content, same id. */
export const cardIdFor = ({ title = '', kind = 'note', source = '', text = '' }) =>
  `card_${createHash('sha256').update([kind, title, source, text].join('\u0000')).digest('hex').slice(0, 24)}`

/**
 * Open the plane for one installation. `home` is the install root, the same
 * directory DS Bot keeps `bots/`, `memory/` and `chat-index.sqlite` in.
 */
export async function openKnowledge(home, { embed = null } = {}) {
  if (!home) throw new KnowledgeError('home is required', 500)
  const { DatabaseSync } = await import('node:sqlite')
  const dir = join(home, 'knowledge')
  mkdirSync(dir, { recursive: true })
  const open = (path, ddl) => {
    const db = new DatabaseSync(path)
    db.exec(ddl)
    return db
  }
  const db = open(join(dir, 'store.sqlite'), STORE_DDL)
  const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0
  if (version > SCHEMA_VERSION) {
    db.close()
    throw new KnowledgeError(`knowledge store is version ${version}, this build understands up to ${SCHEMA_VERSION}`, 500)
  }
  ensureColumn(db, 'chunks', 'vector', 'BLOB')
  ensureColumn(db, 'drafts', 'target_path', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'drafts', 'target_mode', "TEXT NOT NULL DEFAULT ''")
  if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  const bots = new Map()
  const safe = id => String(id).replace(/[^a-z0-9._-]/gi, '_') || 'bot'
  return {
    home,
    dir,
    db,
    /** Optional embedding provider. Absent means lexical search only. */
    embed,
    /** A Bot's read-only copy. Created empty on first use. */
    bot(botId) {
      const key = safe(botId)
      if (!bots.has(key)) {
        const botDir = join(dir, 'bots', key)
        mkdirSync(botDir, { recursive: true })
        const bot = open(join(botDir, 'index.sqlite'), BOT_DDL)
        ensureColumn(bot, 'docs', 'vector', 'BLOB')
        bots.set(key, bot)
      }
      return bots.get(key)
    },
    close() {
      for (const bot of bots.values()) bot.close()
      bots.clear()
      db.close()
    },
  }
}

// ---------------------------------------------------------------- cards

const CARD_FIELDS = 'id, title, kind, text, source, tags, acl, version, created, updated, deleted'

const shapeCard = row => row && ({
  ...row,
  tags: JSON.parse(row.tags || '[]'),
  deleted: row.deleted === 1,
})

/** Insert or update a card. Identical content is a no-op, not a new version. */
export function putCard(db, input = {}) {
  const title = String(input.title ?? '').trim()
  const kind = String(input.kind ?? 'note').trim() || 'note'
  const source = String(input.source ?? '').trim()
  const text = String(input.text ?? '').trim()
  if (!text) throw new KnowledgeError('text is required')
  const tags = Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean) : []
  const id = String(input.id ?? '').trim() || cardIdFor({ title, kind, source, text })
  const existing = db.prepare(`SELECT ${CARD_FIELDS} FROM cards WHERE id = ?`).get(id)
  const unchanged = existing && !existing.deleted && existing.title === title && existing.kind === kind
    && existing.text === text && existing.source === source && existing.tags === JSON.stringify(tags)
  if (unchanged) return shapeCard(existing)

  const time = now()
  db.exec('BEGIN')
  try {
    if (existing) {
      db.prepare(`UPDATE cards SET title = ?, kind = ?, text = ?, source = ?, tags = ?, tokens = ?, version = version + 1, updated = ?, deleted = 0 WHERE id = ?`)
        .run(title, kind, text, source, JSON.stringify(tags), cjkTokens(text), time, id)
      db.prepare('DELETE FROM chunks WHERE card_id = ?').run(id)
    } else {
      db.prepare(`INSERT INTO cards(id, title, kind, text, source, tags, tokens, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, title, kind, text, source, JSON.stringify(tags), cjkTokens(text), time, time)
    }
    const insert = db.prepare('INSERT INTO chunks(card_id, n, text, tokens) VALUES (?, ?, ?, ?)')
    for (const [n, chunk] of chunksOf(text).entries()) insert.run(id, n, chunk, cjkTokens(chunk))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getCard(db, id)
}

export function getCard(db, id) {
  return shapeCard(db.prepare(`SELECT ${CARD_FIELDS} FROM cards WHERE id = ?`).get(String(id)))
}

export function listCards(db, { limit = 50, offset = 0, kind = '', includeDeleted = false } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 200)
  const rows = kind
    ? db.prepare(`SELECT ${CARD_FIELDS} FROM cards WHERE deleted = ${includeDeleted ? '0 OR deleted = 1' : '0'} AND kind = ? ORDER BY updated DESC LIMIT ? OFFSET ?`).all(String(kind), cap, Number(offset) || 0)
    : db.prepare(`SELECT ${CARD_FIELDS} FROM cards WHERE deleted = ${includeDeleted ? '0 OR deleted = 1' : '0'} ORDER BY updated DESC LIMIT ? OFFSET ?`).all(cap, Number(offset) || 0)
  return rows.map(shapeCard)
}

/**
 * Tombstone a card: the row stays (so a sync elsewhere can learn it is gone),
 * its chunks go (so it stops matching and stops being materialized).
 */
export function deleteCard(db, id) {
  const card = db.prepare('SELECT id, deleted FROM cards WHERE id = ?').get(String(id))
  if (!card) return false
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE cards SET deleted = 1, updated = ? WHERE id = ?').run(now(), String(id))
    db.prepare('DELETE FROM chunks WHERE card_id = ?').run(String(id))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return true
}

// ---------------------------------------------------------------- claims

/**
 * A claim selects a closure: explicit cards, a kind, tags, and/or a saved
 * question. On one machine this is a saved query, not a subscription — the
 * copy is rebuilt on demand.
 */
export function putClaim(db, { botId, scope = {}, mode = 'live', label = '', id = '' } = {}) {
  if (!botId) throw new KnowledgeError('botId is required')
  if (typeof scope !== 'object' || scope === null) throw new KnowledgeError('scope must be an object')
  const claimId = String(id).trim() || `claim_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const json = JSON.stringify(scope)
  const existing = db.prepare('SELECT id, created FROM claims WHERE id = ?').get(claimId)
  if (existing) {
    db.prepare('UPDATE claims SET bot_id = ?, scope = ?, mode = ?, label = ? WHERE id = ?')
      .run(String(botId), json, String(mode), String(label), claimId)
  } else {
    db.prepare('INSERT INTO claims(id, bot_id, label, scope, mode, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(claimId, String(botId), String(label), json, String(mode), now())
  }
  return listClaims(db, botId).find(claim => claim.id === claimId)
}

export function listClaims(db, botId = '') {
  const rows = botId
    ? db.prepare('SELECT * FROM claims WHERE bot_id = ? ORDER BY created').all(String(botId))
    : db.prepare('SELECT * FROM claims ORDER BY created').all()
  return rows.map(row => ({ ...row, scope: JSON.parse(row.scope || '{}') }))
}

export function deleteClaim(db, id) {
  return db.prepare('DELETE FROM claims WHERE id = ?').run(String(id)).changes > 0
}

// A guard against a claim accidentally copying everything, not a policy. An
// empty scope means "all of it", and it must not quietly stop at 500 — that is
// how a knowledge base ends up half-present with nobody noticing (it did).
export const CLAIM_MAX = 20_000
export const CLAIM_LIMIT_MAX = 200_000

/** How many cards a claim may cover. A claim's own `limit` can raise the guard. */
export function claimCap(scope = {}) {
  const asked = Number(scope?.limit)
  return asked > 0 ? Math.min(asked, CLAIM_LIMIT_MAX) : CLAIM_MAX
}

export function authorizedCardIds(db, botId) {
  const ids = new Set()
  for (const claim of listClaims(db, botId)) for (const id of claimCards(db, claim.scope)) ids.add(id)
  return ids
}

export function claimCards(db, scope = {}, { max } = {}) {
  const cap = max ?? claimCap(scope)
  const wanted = Array.isArray(scope.cardIds) && scope.cardIds.length > 0 ? new Set(scope.cardIds.map(String)) : null
  const kinds = new Set((Array.isArray(scope.kinds) ? scope.kinds : []).map(String))
  const tags = (Array.isArray(scope.tags) ? scope.tags : []).map(String)
  const rows = scope.query
    ? searchCards(db, String(scope.query), { limit: Math.min(cap, 2_000) })
    : db.prepare('SELECT id, kind, tags FROM cards WHERE deleted = 0').all()
  return rows
    .filter(row => !wanted || wanted.has(row.id))
    .filter(row => kinds.size === 0 || kinds.has(row.kind))
    .filter(row => tags.length === 0 || tags.some(tag => JSON.parse(row.tags || '[]').includes(tag)))
    .map(row => row.id)
    .slice(0, cap)
}

/**
 * Rebuild a Bot's copy from all of its claims. Full rebuild, on purpose: the
 * copy is small, and a rebuild cannot drift the way an incremental apply can.
 */
export function syncBot(kb, botId) {
  const bot = kb.bot(botId)
  // Pin the central model and chunks to one snapshot while materializing the copy.
  // Also serializes indexing and human imports against the copy operation.
  kb.db.exec('BEGIN IMMEDIATE')
  let botTransaction = false
  try {
    const claims = listClaims(kb.db, botId)
    const model = embedModel(kb.db)
    const cardOf = kb.db.prepare('SELECT id, title, source, text FROM cards WHERE id = ? AND deleted = 0')
    const chunksOfCard = kb.db.prepare('SELECT n, text, vector FROM chunks WHERE card_id = ? ORDER BY n')
    const insert = bot.prepare('INSERT OR REPLACE INTO docs(id, card_id, claim_id, title, text, source, tokens, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const insertDocument = bot.prepare('INSERT OR REPLACE INTO documents(id, title, source, text, version) VALUES (?, ?, ?, ?, ?)')
    let cards = 0, chunks = 0, capped = false
    bot.exec('BEGIN IMMEDIATE')
    botTransaction = true
    bot.exec('DELETE FROM docs; DELETE FROM documents')
    bot.prepare("INSERT INTO meta(key, value) VALUES('embed_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(model)
    bot.prepare("INSERT INTO meta(key, value) VALUES('document_snapshot_version', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
    for (const claim of claims) {
      const ids = claimCards(kb.db, claim.scope)
      if (ids.length >= claimCap(claim.scope)) capped = true
      let mine = 0
      for (const id of ids) {
        const card = cardOf.get(id)
        if (!card) continue
        mine++
        cards++
        const version = createHash('sha256').update(JSON.stringify([card.title, card.source, card.text])).digest('hex')
        insertDocument.run(id, card.title, card.source, card.text, version)
        for (const chunk of chunksOfCard.all(id)) {
          insert.run(`${id}#${chunk.n}`, id, claim.id, card.title, chunk.text, card.source, cjkTokens(chunk.text), chunk.vector ?? null)
          chunks++
        }
      }
      kb.db.prepare('UPDATE claims SET synced = ?, cards = ? WHERE id = ?').run(now(), mine, claim.id)
    }
    bot.prepare("INSERT INTO meta(key, value) VALUES('document_snapshot_truncated', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(capped ? '1' : '0')
    bot.exec('COMMIT')
    botTransaction = false
    // SQLite data_version does not change for writes on this same connection.
    bot.__vectorMatrix = null
    kb.db.exec('COMMIT')
    return { botId: String(botId), claims: claims.length, cards, chunks, truncated: capped }
  } catch (error) {
    if (botTransaction) bot.exec('ROLLBACK')
    kb.db.exec('ROLLBACK')
    throw error
  }
}

/** Model provenance and vector coverage of a materialized copy. */
export function botVectorStats(kb, botId) {
  const bot = kb.bot(botId)
  const model = bot.prepare("SELECT value FROM meta WHERE key = 'embed_model'").get()?.value ?? ''
  const counts = bot.prepare('SELECT count(*) AS chunks, count(vector) AS embedded FROM docs').get()
  return { model, chunks: counts.chunks, embedded: counts.embedded, pending: counts.chunks - counts.embedded }
}

/**
 * Search one Bot's copy, packed into a character budget. With a provider the
 * lexical and the semantic rankings are fused by rank; without one this is
 * plain BM25 and nothing changes.
 */
export async function botSearch(kb, botId, { q = '', budget = 1600, limit = 40, provider = null } = {}) {
  const bot = kb.bot(botId)
  const cap = Math.min(Math.max(Number(limit) || 40, 1), 200)
  let vector = null
  let semantic = provider ? { status: 'no_vectors' } : { status: 'disabled' }
  if (provider) {
    const before = botVectorStats(kb, botId)
    if (before.embedded && before.model && before.model === provider.name) {
      ;[vector] = await provider.embed([inputOf(provider, 'query', { text: q })], { kind: 'query' })
      if (!vector || !Number.isSafeInteger(vector.length) || vector.length < 1 || (provider.dim && vector.length !== provider.dim) || !Array.from(vector).every(Number.isFinite)) {
        throw new KnowledgeError('embedding provider returned an invalid query vector', 500)
      }
    } else if (before.embedded) {
      semantic = { status: 'model_mismatch', model: before.model || null, expected: provider.name }
    }
  }
  // Recheck after inference, and read lexical + vector data in the same snapshot.
  // A human may have synced the copy during the await above.
  bot.exec('BEGIN')
  let rows, mode = 'lexical'
  try {
    const lexical = searchDocs(bot, q, { limit: cap })
    rows = lexical
    if (vector) {
      const after = botVectorStats(kb, botId)
      if (after.embedded && after.model === provider.name) {
        const ranked = vectorSearchDocs(bot, vector, { limit: cap })
        rows = fuseRRF([lexical, ranked]).map(entry => entry.row)
        mode = ranked.length > 0 ? 'hybrid' : 'lexical'
        semantic = { status: 'ready', model: after.model, embedded: after.embedded, pending: after.pending }
      } else {
        semantic = after.embedded ? { status: 'model_mismatch', model: after.model || null, expected: provider.name } : { status: 'no_vectors' }
      }
    }
    bot.exec('COMMIT')
  } catch (error) {
    bot.exec('ROLLBACK')
    throw error
  }
  // A queued or failed sync must not leave a revoked claim searchable.
  const authorized = authorizedCardIds(kb.db, botId)
  rows = rows.filter(row => authorized.has(row.card_id))
  const packed = packBudget(rows, { budget: Math.max(Number(budget) || 1600, 200) })
  if (packed.picked.length > 0) {
    const mark = bot.prepare('INSERT INTO recalls(doc_id, time, hits) VALUES (?, ?, 1) ON CONFLICT DO NOTHING')
    for (const row of packed.picked) {
      try { mark.run(row.id, now()) } catch { /* recall stats are best effort */ }
    }
  }
  return { ...packed, block: renderBlock(packed.picked, packed.dropped), query: String(q), mode, semantic }
}

export function botStats(kb, botId) {
  const bot = kb.bot(botId)
  return {
    botId: String(botId),
    docs: bot.prepare('SELECT count(*) AS n FROM docs').get()?.n ?? 0,
    claims: listClaims(kb.db, botId).length,
  }
}

// ---------------------------------------------------------------- vectors

export const embedModel = db => db.prepare("SELECT value FROM meta WHERE key = 'embed_model'").get()?.value ?? ''

export function setEmbedModel(db, model) {
  db.prepare("INSERT INTO meta(key, value) VALUES('embed_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(model))
}

/** How much of the store still has no vector, and which model made the ones it has. */
export function embedStats(db) {
  const one = sql => db.prepare(sql).get()?.n ?? 0
  return {
    model: embedModel(db),
    chunks: one('SELECT count(*) AS n FROM chunks'),
    embedded: one('SELECT count(*) AS n FROM chunks WHERE vector IS NOT NULL'),
    pending: one('SELECT count(*) AS n FROM chunks WHERE vector IS NULL'),
  }
}

/**
 * Embed the chunks that have no vector yet, in batches, committing per batch so
 * a long run can be interrupted and resumed. This is the expensive step: a
 * 300M model on a CPU takes minutes per thousand chunks, which is why it is a
 * job and not part of `putCard`.
 */
export async function embedPending(db, provider, { batch = 8, limit = 0, onProgress, reembed = false, sourcePrefix = '', kind = '' } = {}) {
  if (!provider || !provider.name) throw new KnowledgeError('a named embedding provider is required', 501)
  const batchSize = Number(batch), cap = Number(limit)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 128) throw new KnowledgeError('batch must be an integer between 1 and 128')
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > 1_000_000) throw new KnowledgeError('limit must be an integer between 0 and 1000000')
  if (typeof sourcePrefix !== 'string' || sourcePrefix.length > 200) throw new KnowledgeError('invalid source prefix')
  if (typeof kind !== 'string' || kind.length > 100) throw new KnowledgeError('invalid card kind')

  // Record provenance before committing the first vector. An interrupted job
  // cannot leave unlabelled vectors that a different model silently adopts.
  db.exec('BEGIN IMMEDIATE')
  try {
    const stored = embedModel(db)
    const embedded = embedStats(db).embedded
    if (embedded > 0 && stored !== provider.name) {
      if (!reembed) throw new KnowledgeError(`the store holds vectors from ${stored || 'an unknown model'}; pass reembed to replace them`, 409)
      db.exec('UPDATE chunks SET vector = NULL')
    }
    setEmbedModel(db, provider.name)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const select = `SELECT c.rowid, c.n, c.text, c.card_id, k.title FROM chunks c JOIN cards k ON k.id = c.card_id WHERE c.vector IS NULL AND k.deleted = 0${sourcePrefix ? ' AND substr(k.source, 1, length(?)) = ?' : ''}${kind ? ' AND k.kind = ?' : ''} ORDER BY c.rowid`
  const params = [...(sourcePrefix ? [sourcePrefix, sourcePrefix] : []), ...(kind ? [kind] : [])]
  const rows = cap ? db.prepare(`${select} LIMIT ?`).all(...params, cap) : db.prepare(select).all(...params)
  // Only attach a vector if its original chunk and title are still present.
  // Another process may edit a document while the model is computing.
  const update = db.prepare(`UPDATE chunks SET vector = ? WHERE rowid = ? AND card_id = ? AND n = ? AND text = ? AND vector IS NULL AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND title = ? AND deleted = 0)`)
  const started = now()
  let done = 0
  for (let at = 0; at < rows.length; at += batchSize) {
    const slice = rows.slice(at, at + batchSize)
    const inputs = slice.map(row => inputOf(provider, 'document', { text: row.text, title: row.title }))
    const vectors = await provider.embed(inputs, { kind: 'document' })
    if (!Array.isArray(vectors) || vectors.length !== slice.length) throw new KnowledgeError('embedding provider returned the wrong number of vectors', 500)
    const expectedDim = Number(provider.dim) || vectors[0]?.length
    for (const vector of vectors) {
      if (!vector || !Number.isSafeInteger(vector.length) || vector.length < 1 || vector.length !== expectedDim || !Array.from(vector).every(Number.isFinite)) {
        throw new KnowledgeError('embedding provider returned an invalid vector', 500)
      }
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (embedModel(db) !== provider.name) throw new KnowledgeError('embedding model changed while indexing; restart the job', 409)
      for (let i = 0; i < slice.length; i++) {
        const row = slice[i]
        done += Number(update.run(encodeVector(vectors[i]), row.rowid, row.card_id, row.n, row.text, row.card_id, row.title).changes)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    onProgress?.({ done, attempted: Math.min(at + batchSize, rows.length), total: rows.length })
  }
  return { ...embedStats(db), processed: done, ms: now() - started }
}

// ---------------------------------------------------------------- drafts

/** A Bot's contribution: a draft only a person can publish. */
export function putDraft(db, { botId = '', title = '', text = '', source = '', targetPath = '', targetMode = '' } = {}) {
  const body = String(text ?? '').trim()
  if (!body) throw new KnowledgeError('text is required')
  const id = `draft_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  db.prepare('INSERT INTO drafts(id, bot_id, title, text, source, created, target_path, target_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, String(botId), String(title).trim(), body, String(source).trim(), now(), String(targetPath), String(targetMode))
  return getDraft(db, id)
}

export function getDraft(db, id) {
  return db.prepare('SELECT * FROM drafts WHERE id = ?').get(String(id)) ?? null
}

export function listDrafts(db, { status = 'pending', limit = 50 } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 200)
  return status
    ? db.prepare('SELECT * FROM drafts WHERE status = ? ORDER BY created DESC LIMIT ?').all(String(status), cap)
    : db.prepare('SELECT * FROM drafts ORDER BY created DESC LIMIT ?').all(cap)
}

/** Publishing is the human step: draft in, card out. */
export function approveDraft(db, id, patch = {}) {
  const draft = getDraft(db, id)
  if (!draft) throw new KnowledgeError('draft not found', 404)
  if (draft.status !== 'pending') throw new KnowledgeError(`draft is ${draft.status}`, 409)
  const card = putCard(db, {
    title: patch.title ?? draft.title,
    text: patch.text ?? draft.text,
    source: patch.source ?? (draft.source || `draft ${draft.id}`),
    kind: patch.kind ?? 'note',
    tags: patch.tags ?? [],
  })
  db.prepare('UPDATE drafts SET status = ?, decided = ?, card_id = ? WHERE id = ?').run('published', now(), card.id, draft.id)
  return { draft: getDraft(db, draft.id), card }
}

export function rejectDraft(db, id) {
  const draft = getDraft(db, id)
  if (!draft) throw new KnowledgeError('draft not found', 404)
  if (draft.status !== 'pending') throw new KnowledgeError(`draft is ${draft.status}`, 409)
  db.prepare('UPDATE drafts SET status = ?, decided = ? WHERE id = ?').run('rejected', now(), draft.id)
  return getDraft(db, draft.id)
}

export function stats(kb) {
  const one = sql => kb.db.prepare(sql).get()?.n ?? 0
  return {
    version: SCHEMA_VERSION,
    cards: one('SELECT count(*) AS n FROM cards WHERE deleted = 0'),
    chunks: one('SELECT count(*) AS n FROM chunks'),
    claims: one('SELECT count(*) AS n FROM claims'),
    bots: one('SELECT count(DISTINCT bot_id) AS n FROM claims'),
    drafts: one("SELECT count(*) AS n FROM drafts WHERE status = 'pending'"),
  }
}
