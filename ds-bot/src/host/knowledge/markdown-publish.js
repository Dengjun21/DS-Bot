// Owner-reviewed Markdown publication. Bot-provided paths are suggestions only:
// the owner selects an imported root and reviews the exact existing/proposed text.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { markdownCard, rootIdOf } from './markdown.js'
import { getDraft, putCard } from './store.js'

const MAX_BYTES = 2 * 1024 * 1024
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const busy = new WeakMap()
const failure = message => new Error(message)

export function validateMarkdownPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1000 || value !== value.trim() || value.includes('\\') || value.startsWith('/') || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw failure('Use a relative Markdown path inside the selected folder')
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.length > 200 || /[<>:"|?*]/.test(part) || /[. ]$/.test(part)) || !/\.md$/i.test(parts.at(-1))) throw failure('Use a relative Markdown path with valid folder names and a .md filename')
  return value
}

async function optionalStat(path) {
  try { return await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function rootAndTarget(kb, rootId, relative, createDirs = false) {
  if (typeof rootId !== 'string' || !/^[a-f0-9]{16}$/.test(rootId)) throw failure('Invalid imported folder')
  const root = kb.db.prepare('SELECT value FROM meta WHERE key = ?').get(`root:${rootId}`)?.value
  if (!root || await realpath(root) !== root || rootIdOf(root) !== rootId || !(await lstat(root)).isDirectory()) throw failure('Imported folder is unavailable or has changed; reimport it')
  const parts = validateMarkdownPath(relative).split('/')
  let dir = root, missing = false
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    if (missing && !createDirs) continue
    let info = await optionalStat(dir)
    if (!info && createDirs) { try { await mkdir(dir) } catch (error) { if (error.code !== 'EEXIST') throw error }; info = await optionalStat(dir) }
    if (!info) { missing = true; continue }
    if (info.isSymbolicLink() || !info.isDirectory()) throw failure('Target folders must be real directories, not symbolic links')
  }
  return { root, dir, path: join(dir, parts.at(-1)), missing }
}
async function readTarget(target) {
  if (target.missing) return null
  const info = await optionalStat(target.path)
  if (!info) return null
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw failure('Target must be a regular file, not a symbolic or hard link')
  if (info.size > MAX_BYTES) throw failure('Target file is too large to review')
  const handle = await open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const actual = await handle.stat()
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== info.dev || actual.ino !== info.ino) throw failure('Target changed; review it again')
    const bytes = await handle.readFile()
    if (bytes.length > MAX_BYTES) throw failure('Target file is too large to review')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { text, digest: hash(bytes), mode: actual.mode & 0o777, dev: actual.dev, ino: actual.ino }
  } finally { await handle.close() }
}
export async function previewMarkdown(kb, { id, root, path, mode }) {
  if (!['create', 'update'].includes(mode)) throw failure('Choose create or update')
  const relative = validateMarkdownPath(path)
  const target = await rootAndTarget(kb, root, relative)
  const current = await readTarget(target)
  let journal
  try { journal = id && JSON.parse(kb.db.prepare('SELECT value FROM meta WHERE key = ?').get(`draft_markdown:${id}`)?.value ?? 'null') } catch { throw failure('Invalid publication journal; inspect the file before continuing') }
  const recovery = Boolean(journal && journal.root === root && journal.path === relative && journal.mode === mode && current?.digest === journal.newHash)
  if (mode === 'create' && current && !recovery) throw failure('File already exists; choose update and review it')
  if (mode === 'update' && !current) throw failure('File does not exist; choose create')
  return { root, path: relative, mode, text: current?.text ?? '', digest: current?.digest ?? 'absent', recovery }
}

// File replacement and SQLite cannot form one transaction. A durable journal
// permits the owner to retry indexing/finalization if a write succeeded first.
export async function publishMarkdown(kb, { id, root, path, mode, text, digest }, { beforePublish, onCommit } = {}) {
  let locks = busy.get(kb.db)
  if (!locks) { locks = new Set(); busy.set(kb.db, locks) }
  if (locks.size) throw failure('Another Markdown proposal is being published; retry shortly')
  locks.add(id)
  let temp = '', fileWritten = false
  const key = `draft_markdown:${id}`
  const get = kb.db.prepare('SELECT value FROM meta WHERE key = ?')
  const set = kb.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const del = kb.db.prepare('DELETE FROM meta WHERE key = ?')
  try {
    const draft = getDraft(kb.db, id)
    if (!draft || draft.status !== 'pending') throw failure('Proposal is no longer pending')
    if (typeof text !== 'string' || !text.trim() || text.length > 20000) throw failure('Markdown content is required (maximum 20000 characters)')
    const relative = validateMarkdownPath(path)
    if (!['create', 'update'].includes(mode) || typeof digest !== 'string') throw failure('Review the target before publishing')
    const data = Buffer.from(text, 'utf8'), newHash = hash(data)
    const previous = get.get(key)?.value
    let journal
    try { journal = previous ? JSON.parse(previous) : null } catch { throw failure('Invalid publication journal; inspect the file before continuing') }
    if (journal && (journal.root !== root || journal.path !== relative || journal.mode !== mode || journal.newHash !== newHash)) throw failure('A previous publication may have written the file. Retry it unchanged or inspect the target before continuing')
    const check = await rootAndTarget(kb, root, relative)
    let existing = await readTarget(check)
    const recover = journal && existing?.digest === newHash
    if (!recover && (mode === 'create' ? existing || digest !== 'absent' : !existing || existing.digest !== digest)) throw failure('File changed since review. Review it again before publishing')
    if (!recover) {
      const priorBots = beforePublish?.(markdownCard(check.root, root, relative, text).id) ?? []
      journal = { root, path: relative, mode, newHash, priorBots }
      // Keep the owner's edited content with the journal so it survives a
      // restart between the filesystem write and database finalization.
      kb.db.exec('BEGIN IMMEDIATE')
      try {
        kb.db.prepare('UPDATE drafts SET text = ? WHERE id = ? AND status = ?').run(text, id, 'pending')
        set.run(key, JSON.stringify(journal))
        kb.db.exec('COMMIT')
      } catch (error) { kb.db.exec('ROLLBACK'); throw error }
      const target = await rootAndTarget(kb, root, relative, true)
      existing = await readTarget(target)
      if (mode === 'create' ? existing || digest !== 'absent' : !existing || existing.digest !== digest) throw failure('File changed since review. Review it again before publishing')
      temp = join(target.dir, `.ds-bot-${randomUUID()}.tmp`)
      const handle = await open(temp, 'wx', existing?.mode ?? 0o600)
      try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
      if (existing) await chmod(temp, existing.mode)
      // Recheck after writing the temporary file. Node has no portable atomic
      // compare-and-swap rename; do not run concurrent external editors here.
      const checked = await readTarget(await rootAndTarget(kb, root, relative))
      if (mode === 'create' ? checked : !checked || checked.digest !== digest || checked.dev !== existing.dev || checked.ino !== existing.ino) throw failure('File changed during publication. Review it again')
      if (mode === 'create') { await link(temp, target.path); fileWritten = true; await unlink(temp); temp = '' }
      else { await rename(temp, target.path); fileWritten = true; temp = '' }
    } else fileWritten = true
    const card = putCard(kb.db, markdownCard(check.root, root, relative, text))
    let index
    kb.db.exec('BEGIN IMMEDIATE')
    try {
      const update = kb.db.prepare("UPDATE drafts SET status = 'published', decided = ?, card_id = ? WHERE id = ? AND status = 'pending'").run(Date.now(), card.id, id)
      if (!update.changes) throw failure('Proposal is no longer pending')
      index = onCommit?.(card, journal?.priorBots ?? [], root)
      del.run(key)
      kb.db.exec('COMMIT')
    } catch (error) { kb.db.exec('ROLLBACK'); throw error }
    return { draft: getDraft(kb.db, id), card, rootId: root, path: relative, recovered: Boolean(recover), ...(index ? { index } : {}) }
  } catch (error) {
    if (fileWritten) throw failure(`The Markdown file was written, but publication did not finish: ${error.message}. Retry this proposal unchanged.`)
    // If an existing journal belongs to an interrupted previous attempt, retain it.
    const old = get.get(key)?.value
    if (old) {
      try {
        const journal = JSON.parse(old)
        const target = await rootAndTarget(kb, journal.root, journal.path)
        const actual = await readTarget(target)
        if (!actual || actual.digest !== journal.newHash) del.run(key)
      } catch { /* Keep the journal when its target cannot be inspected. */ }
    }
    throw error
  } finally {
    if (temp) await unlink(temp).catch(() => {})
    locks.delete(id)
  }
}
