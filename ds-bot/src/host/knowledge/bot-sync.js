// Durable owner-triggered updates to per-Bot copies after a claim changes.
// Writes to this queue are committed in the same transaction as the claim.
import { randomUUID } from 'node:crypto'
import { syncBot } from './store.js'

const PREFIX = 'bot_sync:'
const LAST = 'bot_synced:'
const keyOf = id => {
  if (typeof id !== 'string' || !/^[a-z0-9_-][a-z0-9._-]*$/i.test(id)) throw new Error('Invalid Bot ID')
  return PREFIX + id
}

export function createBotSyncQueue(kb, { allowed = () => true, canSync = () => true, sync = syncBot } = {}) {
  let closed = false, scheduled = null, active = ''
  const get = kb.db.prepare('SELECT value FROM meta WHERE key = ?')
  const set = kb.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const del = kb.db.prepare('DELETE FROM meta WHERE key = ? AND value = ?')
  const fail = kb.db.prepare('UPDATE meta SET value = ? WHERE key = ? AND value = ?')
  const next = kb.db.prepare("SELECT key, value FROM meta WHERE key GLOB 'bot_sync:*' AND value GLOB 'queued:*' ORDER BY key LIMIT 1")
  const mark = id => { set.run(keyOf(id), `queued:${randomUUID()}`) }
  const status = id => {
    const value = get.get(keyOf(id))?.value ?? ''
    let lastSync = null
    try { lastSync = JSON.parse(get.get(LAST + id)?.value ?? 'null') } catch { /* Ignore invalid metadata. */ }
    return { state: value.startsWith('queued:') ? (active === id ? 'running' : 'queued') : value || (lastSync ? 'complete' : 'idle'), lastSync }
  }
  // The copy is built in a separate SQLite transaction. A newer claim change
  // from another process must not be acknowledged or removed afterwards.
  const completeManual = (id, expected, result) => {
    const key = keyOf(id)
    kb.db.exec('BEGIN IMMEDIATE')
    try {
      if ((get.get(key)?.value ?? '') === expected) {
        set.run(LAST + id, JSON.stringify({ at: Date.now(), cards: result.cards, truncated: Boolean(result.truncated) }))
        if (expected) del.run(key, expected)
      }
      kb.db.exec('COMMIT')
    } catch (error) { kb.db.exec('ROLLBACK'); throw error }
  }
  const kick = () => {
    if (closed || scheduled || active || !allowed()) return
    scheduled = setImmediate(() => {
      scheduled = null
      if (closed || !allowed()) return
      let row
      try { row = next.get() } catch (error) { console.warn('[ds-bot] Could not read the knowledge sync queue:', error.message); return }
      if (!row) return
      const id = row.key.slice(PREFIX.length)
      active = id
      let queueAvailable = true
      try {
        if (!canSync(id)) throw new Error('Bot is no longer available')
        const result = sync(kb, id)
        completeManual(id, row.value, result)
      } catch (error) {
        try { fail.run(`error:${String(error?.message ?? error).slice(0, 300)}`, row.key, row.value) } catch (writeError) {
          queueAvailable = false
          console.warn('[ds-bot] Could not record a knowledge sync failure:', writeError.message)
        }
      } finally {
        active = ''
        if (!closed && queueAvailable && allowed()) {
          try { if (next.get()) kick() } catch (error) { console.warn('[ds-bot] Could not read the knowledge sync queue:', error.message) }
        }
      }
    })
  }
  const observed = id => get.get(keyOf(id))?.value ?? ''
  kick()
  return { mark, kick, status, observed, completeManual, close() { closed = true; if (scheduled) clearImmediate(scheduled) } }
}
