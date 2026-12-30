// Bot-side browsing reads only its materialized copy, never an owner path.
import { authorizedCardIds, syncBot } from './store.js'

const PAGE_SIZE = 50
const READ_SIZE = 4000
const ROLE_PROMPT_MAX = 40_000
const ROOT_OTHER = 'other'
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const page = value => {
  const n = value ?? 0
  if (!Number.isSafeInteger(n) || n < 0) throw invalid('Invalid offset')
  return n
}
const identifier = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw invalid('Invalid document ID')
  return value.trim()
}

function copy(kb, botId) {
  const bot = kb.bot(botId)
  // Copies from before full-document support must be rebuilt from current
  // claims, rather than reconstructing an inaccurate text from overlaps.
  if (bot.prepare("SELECT value FROM meta WHERE key = 'document_snapshot_version'").get()?.value !== '1') syncBot(kb, botId)
  return bot
}

function location(source) {
  const match = /^markdown:([a-f0-9]{16}):(.+)$/.exec(source)
  return match ? { root: match[1], path: match[2] } : { root: ROOT_OTHER, path: '' }
}

function documents(kb, botId) {
  const bot = copy(kb, botId)
  const permitted = authorizedCardIds(kb.db, botId)
  const items = bot.prepare('SELECT id, title, source FROM documents').all()
    .filter(row => permitted.has(row.id))
    .map(row => ({ ...row, ...location(row.source) }))
  const truncated = bot.prepare("SELECT value FROM meta WHERE key = 'document_snapshot_truncated'").get()?.value === '1'
  return { items, truncated }
}

/** List accessible roots, or one level of the selected root and category. */
export function browseBotDocuments(kb, botId, { root, path = '', offset } = {}) {
  const start = page(offset)
  const { items: all, truncated } = documents(kb, botId)
  if (root === undefined || root === '') {
    const roots = [...new Set(all.map(doc => doc.root))].sort()
    return { kind: 'roots', items: roots.slice(start, start + PAGE_SIZE), total: roots.length, truncated, nextOffset: start + PAGE_SIZE < roots.length ? start + PAGE_SIZE : null }
  }
  if (typeof root !== 'string' || (root !== ROOT_OTHER && !/^[a-f0-9]{16}$/.test(root))) throw invalid('Invalid root')
  if (typeof path !== 'string' || path.length > 4096 || path.startsWith('/') || path.endsWith('/') || path.split('/').some(part => part === '.' || part === '..')) throw invalid('Invalid category')
  if (root === ROOT_OTHER && path) throw invalid('Invalid category')
  const prefix = path ? `${path}/` : ''
  const folders = new Map(), files = []
  for (const doc of all) {
    if (doc.root !== root || !doc.path.startsWith(prefix)) continue
    const remainder = doc.path.slice(prefix.length)
    const slash = remainder.indexOf('/')
    if (slash >= 0) {
      const name = remainder.slice(0, slash)
      folders.set(name, { type: 'folder', name, path: `${prefix}${name}` })
    } else files.push({ type: 'document', id: doc.id, title: doc.title, source: doc.source, path: doc.path })
  }
  const items = [...folders.values()].sort((a, b) => a.name.localeCompare(b.name))
    .concat(files.sort((a, b) => (a.path || a.title).localeCompare(b.path || b.title) || a.id.localeCompare(b.id)))
  return { kind: 'category', root, path, items: items.slice(start, start + PAGE_SIZE), total: items.length, truncated, nextOffset: start + PAGE_SIZE < items.length ? start + PAGE_SIZE : null }
}

function document(kb, botId, id) {
  const wanted = identifier(id)
  const bot = copy(kb, botId)
  if (!authorizedCardIds(kb.db, botId).has(wanted)) throw invalid('Document not available')
  const row = bot.prepare('SELECT id, title, source, text, version FROM documents WHERE id = ?').get(wanted)
  if (!row) throw invalid('Document not available')
  return row
}

function checkVersion(doc, version, offset) {
  if (version !== undefined && (typeof version !== 'string' || version !== doc.version)) throw invalid('Document changed; start again')
  if (offset > 0 && version === undefined) throw invalid('Document version is required after the first page')
}

/** A Markdown heading index; offsets are UTF-16 positions in the synced text. */
export function outlineBotDocument(kb, botId, { id, offset, version } = {}) {
  const doc = document(kb, botId, id)
  const start = page(offset)
  checkVersion(doc, version, start)
  const headings = []
  let cursor = 0, fence = null, previous = null
  for (const line of doc.text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = { char: marker[0], size: marker.length }
      else if (marker[0] === fence.char && marker.length >= fence.size) fence = null
      previous = null
    } else if (!fence) {
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      const underline = /^ {0,3}(=+|-+)\s*$/.exec(line)
      if (heading) {
        headings.push({ level: heading[1].length, title: heading[2].slice(0, 200), offset: cursor })
        previous = null
      } else if (underline && previous) {
        headings.push({ level: underline[1][0] === '=' ? 1 : 2, title: previous.text.slice(0, 200), offset: previous.offset })
        previous = null
      } else previous = line.trim() && !/^( {4}|\s*>|\s*[-+*]\s)/.test(line) ? { text: line.trim(), offset: cursor } : null
    }
    cursor += line.length + 1
  }
  return { id: doc.id, title: doc.title, source: doc.source, version: doc.version, length: doc.text.length, headings: headings.slice(start, start + PAGE_SIZE), total: headings.length, nextOffset: start + PAGE_SIZE < headings.length ? start + PAGE_SIZE : null }
}

/** Read consecutive pages of the exact text from the materialized snapshot. */
export function readBotDocument(kb, botId, { id, offset, version } = {}) {
  const doc = document(kb, botId, id)
  const start = page(offset)
  checkVersion(doc, version, start)
  if (start > doc.text.length) throw invalid('Invalid offset')
  const isHigh = c => c >= 0xd800 && c <= 0xdbff
  const isLow = c => c >= 0xdc00 && c <= 0xdfff
  if (start > 0 && isHigh(doc.text.charCodeAt(start - 1)) && isLow(doc.text.charCodeAt(start))) throw invalid('Invalid offset')
  let end = Math.min(start + READ_SIZE, doc.text.length)
  if (end < doc.text.length && isHigh(doc.text.charCodeAt(end - 1)) && isLow(doc.text.charCodeAt(end))) end--
  return { id: doc.id, title: doc.title, source: doc.source, version: doc.version, offset: start, length: doc.text.length, text: doc.text.slice(start, end), nextOffset: end < doc.text.length ? end : null }
}

/** Load one versioned, currently claimed role document without silent truncation. */
export function readBotRolePrompt(kb, botId, { id, version } = {}) {
  if (typeof version !== 'string' || !version) throw invalid('Role document version is required; inspect it with knowledge_read or knowledge_outline first')
  const first = readBotDocument(kb, botId, { id, version })
  if (first.length > ROLE_PROMPT_MAX) throw invalid(`Role document exceeds ${ROLE_PROMPT_MAX} characters; choose a shorter role document`)
  let text = first.text, nextOffset = first.nextOffset
  while (nextOffset !== null) {
    const next = readBotDocument(kb, botId, { id, version, offset: nextOffset })
    text += next.text
    nextOffset = next.nextOffset
  }
  return { id: first.id, title: first.title, source: first.source, version: first.version, text }
}
