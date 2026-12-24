// Human-initiated import of a Markdown folder. The SQLite store is an index and
// working copy for now; import never changes the user's source files.
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { getCard, putCard } from './store.js'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_IMPORT_BYTES = 64 * 1024 * 1024
const MAX_FILES = 20_000
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24)
const normalized = path => path.split(sep).join('/')

export const rootIdOf = root => digest(root).slice(0, 16)
export const categoryTag = (rootId, category = '') => `folder:${rootId}:${category === '.' ? '' : category}`


// Shared identity and category tags keep a reviewed write compatible with reimport.
export function markdownCard(root, rootId, rel, text) {
  const category = normalized(dirname(rel)).replace(/^\.$/, '')
  const parts = category ? category.split('/') : []
  return {
    id: `md_${digest(`${root}\0${rel}`)}`,
    title: basename(rel).replace(/\.md$/i, ''), kind: 'markdown', text: text.trim(),
    source: `markdown:${rootId}:${rel}`,
    tags: [categoryTag(rootId), ...parts.map((_, i) => categoryTag(rootId, parts.slice(0, i + 1).join('/')))],
  }
}

// Symlinks are never followed: a selected knowledge folder must not silently
// pull in material from somewhere else. Fail before importing on any read error.
export async function importMarkdown(kb, folder) {
  const root = await realpath(folder)
  if (!(await stat(root)).isDirectory()) throw new Error('Knowledge folder must be a directory')
  const rootId = rootIdOf(root)
  const collected = []
  let skippedLinks = 0
  let totalBytes = 0
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) { skippedLinks++; continue }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { await walk(path); continue }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
      if (collected.length >= MAX_FILES) throw new Error(`Knowledge folder exceeds ${MAX_FILES} Markdown files`)
      const info = await stat(path)
      if (info.size > MAX_FILE_BYTES) throw new Error(`Markdown file exceeds ${MAX_FILE_BYTES} bytes: ${path}`)
      const bytes = await readFile(path)
      if (bytes.length > MAX_FILE_BYTES) throw new Error(`Markdown file exceeds ${MAX_FILE_BYTES} bytes: ${path}`)
      totalBytes += bytes.length
      if (totalBytes > MAX_IMPORT_BYTES) throw new Error(`Import exceeds ${MAX_IMPORT_BYTES} bytes; select a smaller folder`)
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
      if (!text) throw new Error(`Markdown file is empty: ${path}`)
      const rel = normalized(relative(root, path))
      collected.push(markdownCard(root, rootId, rel, text))
    }
  }
  await walk(root)
  let created = 0, updated = 0, unchanged = 0
  for (const input of collected) {
    const before = getCard(kb.db, input.id)
    const after = putCard(kb.db, input)
    if (!before || before.deleted) created++
    else if (before.version !== after.version) updated++
    else unchanged++
  }
  const prefix = `markdown:${rootId}:`
  const current = new Set(collected.map(item => item.id))
  const missing = kb.db.prepare("SELECT id, source FROM cards WHERE kind = 'markdown' AND deleted = 0").all()
    .filter(row => row.source.startsWith(prefix) && !current.has(row.id))
    .map(row => ({ id: row.id, path: row.source.slice(prefix.length) }))
  return { root, rootId, files: collected.length, bytes: totalBytes, created, updated, unchanged, skippedLinks, missing }
}

export function listFolders(kb, rootId) {
  if (!/^[a-f0-9]{16}$/.test(String(rootId))) throw new Error('Invalid root ID')
  const prefix = `folder:${rootId}:`
  const folders = new Map()
  for (const row of kb.db.prepare("SELECT tags FROM cards WHERE kind = 'markdown' AND deleted = 0").all()) {
    for (const tag of JSON.parse(row.tags)) {
      if (tag.startsWith(prefix)) {
        const category = tag.slice(prefix.length) || '.'
        folders.set(category, (folders.get(category) ?? 0) + 1)
      }
    }
  }
  return [...folders].map(([category, files]) => ({ category, files })).sort((a, b) => a.category.localeCompare(b.category))
}
