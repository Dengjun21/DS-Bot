// One resumable owner-requested background job per imported root. Inference is
// delegated to the same isolated, serialized worker used for Bot queries.
import { embedModel, embedPending } from './store.js'

const KEY = 'index_job:'
const rootKey = root => {
  if (typeof root !== 'string' || !/^[a-f0-9]{16}$/.test(root)) throw new Error('Invalid root ID')
  return KEY + root
}

export function createIndexJobs(kb, worker, { batch = 8, allowed = () => true } = {}) {
  let closed = false, scheduled = null, running = null, active = ''
  const get = kb.db.prepare('SELECT value FROM meta WHERE key = ?')
  const set = kb.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const del = kb.db.prepare('DELETE FROM meta WHERE key = ?')
  const queued = kb.db.prepare("SELECT key FROM meta WHERE key GLOB 'index_job:*' AND value = 'queued' ORDER BY key LIMIT 1")
  const counts = kb.db.prepare("SELECT count(*) AS total, count(c.vector) AS embedded FROM chunks c JOIN cards k ON k.id = c.card_id WHERE k.deleted = 0 AND substr(k.source, 1, length(?)) = ?")
  const status = root => {
    const key = rootKey(root), prefix = `markdown:${root}:`
    const { total, embedded } = counts.get(prefix, prefix)
    const value = get.get(key)?.value ?? ''
    const state = active === root && value === 'queued' ? 'running' : value || (total && total === embedded ? 'complete' : 'idle')
    return { state, total, embedded, pending: total - embedded, model: embedModel(kb.db) }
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
      if (!/^[a-f0-9]{16}$/.test(root)) { del.run(row.key); continue }
      active = root
      try {
        while (!closed && allowed() && get.get(row.key)?.value === 'queued') {
          const before = status(root)
          if (!before.pending) { del.run(row.key); break }
          const result = await embedPending(kb.db, worker, { limit: batch, batch, sourcePrefix: `markdown:${root}:` })
          if (closed || get.get(row.key)?.value !== 'queued') break
          if (!result.processed && status(root).pending) throw new Error('No pending chunks could be indexed')
        }
      } catch (error) {
        if (!closed && get.get(row.key)?.value === 'queued') set.run(row.key, `error:${String(error?.message ?? error).slice(0, 300)}`)
      } finally { active = '' }
    }
  }
  const enqueue = root => { const key = rootKey(root); set.run(key, 'queued'); kick(); return status(root) }
  const pause = root => { set.run(rootKey(root), 'paused'); return status(root) }
  kick() // resume unfinished jobs from a previous host session
  return {
    enqueue, pause, status,
    async close() {
      closed = true
      if (scheduled) clearImmediate(scheduled)
      worker.close()
      if (running) await running
    },
  }
}
