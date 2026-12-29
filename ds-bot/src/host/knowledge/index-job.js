// One resumable background job per imported root or reviewed-lesson collection. Inference is
// delegated to the same isolated, serialized worker used for Bot queries.
import { claimCards, embedModel, embedPending, listClaims, syncBot } from './store.js'

const KEY = 'index_job:'
const SYNC_KEY = 'index_synced:'
const rootKey = root => {
  if (typeof root !== 'string' || (root !== 'lessons' && !/^[a-f0-9]{16}$/.test(root))) throw new Error('Invalid root ID')
  return KEY + root
}

export function createIndexJobs(kb, worker, { batch = 8, allowed = () => true, canSync = () => true, sync = syncBot } = {}) {
  let closed = false, scheduled = null, running = null, active = ''
  const get = kb.db.prepare('SELECT value FROM meta WHERE key = ?')
  const set = kb.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const del = kb.db.prepare('DELETE FROM meta WHERE key = ?')
  const queued = kb.db.prepare("SELECT key FROM meta WHERE key GLOB 'index_job:*' AND value IN ('queued', 'syncing') ORDER BY key LIMIT 1")
  const counts = kb.db.prepare("SELECT count(*) AS total, count(c.vector) AS embedded FROM chunks c JOIN cards k ON k.id = c.card_id WHERE k.deleted = 0 AND substr(k.source, 1, length(?)) = ?")
  const lessonCounts = kb.db.prepare("SELECT count(*) AS total, count(c.vector) AS embedded FROM chunks c JOIN cards k ON k.id = c.card_id WHERE k.deleted = 0 AND k.kind = 'note'")
  const status = root => {
    const key = rootKey(root), prefix = `markdown:${root}:`
    const { total, embedded } = root === 'lessons' ? lessonCounts.get() : counts.get(prefix, prefix)
    const value = get.get(key)?.value ?? ''
    const state = active === root && value === 'queued' ? 'running' : value || (total && total === embedded ? 'complete' : 'idle')
    let lastSync = null
    try { lastSync = JSON.parse(get.get(SYNC_KEY + root)?.value ?? 'null') } catch { /* Ignore invalid legacy metadata. */ }
    return { state, total, embedded, pending: total - embedded, model: embedModel(kb.db), lastSync }
  }
  // Match the same claim semantics and limits used by syncBot. Syncing a Bot
  // rebuilds all its current claims, not just the claim that matched this root.
  const affectedBots = (root, onlyBot = '') => {
    const prefix = `markdown:${root}:`
    const rows = root === 'lessons' ? kb.db.prepare("SELECT id FROM cards WHERE deleted = 0 AND kind = 'note'").all() : kb.db.prepare('SELECT id FROM cards WHERE deleted = 0 AND substr(source, 1, length(?)) = ?').all(prefix, prefix)
    const ids = new Set(rows.map(row => row.id))
    const bots = new Set()
    for (const claim of listClaims(kb.db)) {
      if ((onlyBot && claim.bot_id !== onlyBot) || !/^[a-z0-9_-][a-z0-9._-]*$/i.test(claim.bot_id) || !canSync(claim.bot_id) || bots.has(claim.bot_id)) continue
      if (claimCards(kb.db, claim.scope).some(id => ids.has(id))) bots.add(claim.bot_id)
    }
    return [...bots].sort()
  }
  const kick = () => {
    if (closed || scheduled || running) return
    scheduled = setImmediate(() => {
      scheduled = null
      if (closed) return
      running = pump().catch(() => {}).finally(() => { running = null; if (!closed && allowed() && queued.get()) kick() })
    })
  }
  const pump = async () => {
    while (!closed && allowed()) {
      const row = queued.get()
      if (!row) return
      const root = row.key.slice(KEY.length)
      if (root !== 'lessons' && !/^[a-f0-9]{16}$/.test(root)) { del.run(row.key); continue }
      active = root
      try {
        while (!closed && allowed() && get.get(row.key)?.value === 'queued') {
          const before = status(root)
          if (!before.pending) { set.run(row.key, 'syncing'); break }
          const result = await embedPending(kb.db, worker, { limit: batch, batch, ...(root === 'lessons' ? { kind: 'note' } : { sourcePrefix: `markdown:${root}:` }) })
          if (closed || get.get(row.key)?.value !== 'queued') break
          if (!result.processed && status(root).pending) throw new Error('No pending chunks could be indexed')
        }
        if (!closed && allowed() && get.get(row.key)?.value === 'syncing' && status(root).pending) set.run(row.key, 'queued')
        if (!closed && allowed() && get.get(row.key)?.value === 'syncing') {
          const indexed = status(root)
          if (indexed.embedded && indexed.model !== worker.name) throw new Error('Indexed vectors use another or unknown model; resolve the model mismatch before syncing')
          let count = 0, truncated = false
          const processed = new Set()
          while (!closed && allowed() && get.get(row.key)?.value === 'syncing') {
            const botId = affectedBots(root).find(id => !processed.has(id))
            if (!botId) break
            // Yield between full-copy rebuilds so pausing and new imports can
            // take effect; never sync a claim removed while the job was queued.
            await new Promise(resolve => setImmediate(resolve))
            if (closed || !allowed() || get.get(row.key)?.value !== 'syncing') break
            if (status(root).pending) { set.run(row.key, 'queued'); break }
            if (!canSync(botId) || !affectedBots(root, botId).includes(botId)) continue
            const result = sync(kb, botId)
            processed.add(botId)
            count++
            truncated ||= Boolean(result.truncated)
          }
          if (!closed && allowed() && get.get(row.key)?.value === 'syncing' && status(root).pending) set.run(row.key, 'queued')
          if (!closed && allowed() && get.get(row.key)?.value === 'syncing') {
            set.run(SYNC_KEY + root, JSON.stringify({ at: Date.now(), bots: count, truncated }))
            del.run(row.key)
          }
        }
      } catch (error) {
        if (!closed && ['queued', 'syncing'].includes(get.get(row.key)?.value)) set.run(row.key, `error:${String(error?.message ?? error).slice(0, 300)}`)
      } finally { active = '' }
    }
  }
  const enqueue = root => { const key = rootKey(root); set.run(key, 'queued'); kick(); return status(root) }
  // Automatic publication must not silently undo an owner's pause or a failure
  // that requires an explicit retry.
  const enqueueAutomatic = root => {
    const value = get.get(rootKey(root))?.value ?? ''
    return value === 'paused' || value.startsWith('error:') ? status(root) : enqueue(root)
  }
  const pause = root => { set.run(rootKey(root), 'paused'); return status(root) }
  // Recover publication interrupted between its DB commit and job enqueue, and
  // pick up existing unindexed notes, without overriding paused/failed jobs.
  if (!get.get(rootKey('lessons')) && status('lessons').pending) enqueue('lessons')
  kick() // resume unfinished jobs from a previous host session
  return {
    enqueue, enqueueAutomatic, pause, status,
    async close() {
      closed = true
      if (scheduled) clearImmediate(scheduled)
      worker.close()
      if (running) await running
    },
  }
}
