// Computer-owner management only. This dispatcher is never registered as a Bot tool.
import { createHash } from 'node:crypto'
import { categoryTag, importMarkdown, listFolders } from './markdown.js'
import { searchCards } from './search.js'
import { previewMarkdown, publishMarkdown } from './markdown-publish.js'
import { approveDraft, botStats, deleteClaim, getCard, listClaims, putClaim, rejectDraft, syncBot } from './store.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const field = (value, name, max = 1000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${name} is required (maximum ${max} characters)`)
  return value.trim()
}
const pageOffset = value => {
  const n = value ?? 0
  if (!Number.isSafeInteger(n) || n < 0) throw invalid('Invalid offset')
  return n
}

export async function knowledgeOwner(kb, rt, action, body = {}, { markSync, beforeMarkdown, commitMarkdown } = {}) {
  const bot = () => {
    const id = field(body.botId, 'Bot ID', 200)
    if (!/^[a-z0-9_-][a-z0-9._-]*$/i.test(id) || !rt.botOf(id)) throw invalid('Unknown Bot')
    return id
  }
  const changeClaim = (botId, apply) => {
    if (!markSync) return apply()
    kb.db.exec('BEGIN IMMEDIATE')
    try {
      const result = apply()
      if (result) markSync(botId)
      kb.db.exec('COMMIT')
      return result
    } catch (error) { kb.db.exec('ROLLBACK'); throw error }
  }
  const folder = () => {
    const root = field(body.root, 'Root ID', 16)
    const category = field(body.category, 'Category')
    if (!listFolders(kb, root).some(row => row.category === category)) throw invalid('Category not found')
    return { root, category }
  }
  switch (action) {
    case 'import': {
      const result = await importMarkdown(kb, field(body.path, 'Folder path', 4096))
      kb.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`root:${result.rootId}`, result.root)
      return result
    }
    case 'roots': {
      const ids = new Set(kb.db.prepare("SELECT source FROM cards WHERE kind = 'markdown' AND deleted = 0").all().map(row => /^markdown:([a-f0-9]{16}):/.exec(row.source)?.[1]).filter(Boolean))
      for (const row of kb.db.prepare("SELECT key FROM meta WHERE key GLOB 'root:*'").all()) if (/^root:[a-f0-9]{16}$/.test(row.key)) ids.add(row.key.slice(5))
      const name = kb.db.prepare('SELECT value FROM meta WHERE key = ?')
      return [...ids].sort().map(id => ({ id, path: name.get(`root:${id}`)?.value ?? id }))
    }
    case 'folders': return listFolders(kb, field(body.root, 'Root ID', 16))
    case 'files': {
      const { root, category } = folder()
      const all = kb.db.prepare("SELECT id, title, source, tags FROM cards WHERE kind = 'markdown' AND deleted = 0 ORDER BY source").all()
        .filter(row => JSON.parse(row.tags).includes(categoryTag(root, category)))
        .map(({ id, title, source }) => ({ id, title, source }))
      const offset = pageOffset(body.offset)
      return { total: all.length, items: all.slice(offset, offset + 100) }
    }
    case 'search': return searchCards(kb.db, field(body.query, 'Query', 1000), { limit: 50 }).map(({ id, title, source }) => ({ id, title, source }))
    case 'card': {
      const card = getCard(kb.db, field(body.id, 'Card ID', 200))
      if (!card || card.deleted) throw invalid('Card not found')
      return card
    }
    case 'claim-files': {
      const botId = bot()
      const root = field(body.root, 'Root ID', 16)
      if (!/^[a-f0-9]{16}$/.test(root)) throw invalid('Invalid root ID')
      if (!Array.isArray(body.cardIds) || body.cardIds.length === 0 || body.cardIds.length > 1000) throw invalid('Select between 1 and 1000 files')
      const ids = [...new Set(body.cardIds.map(id => field(id, 'Card ID', 200)))].sort()
      const find = kb.db.prepare("SELECT id, title, source FROM cards WHERE id = ? AND kind = 'markdown' AND deleted = 0")
      const cards = ids.map(id => find.get(id))
      if (cards.some(card => !card || !card.source.startsWith(`markdown:${root}:`))) throw invalid('One or more files are not available in this folder')
      const label = ids.length === 1 ? cards[0].title : `Selected files (${ids.length}): ${cards.slice(0, 3).map(card => card.title).join(', ')}${ids.length > 3 ? ' …' : ''}`
      const key = ids.length === 1 ? [botId, 'card', ids[0]] : [botId, 'files', ids]
      const id = `claim_${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24)}`
      return changeClaim(botId, () => putClaim(kb.db, { id, botId, label, scope: { cardIds: ids } }))
    }
    case 'claim': {
      const botId = bot()
      let scope, label, key
      if (body.cardId) {
        const card = getCard(kb.db, field(body.cardId, 'Card ID', 200))
        if (!card || card.deleted) throw invalid('Card not found')
        scope = { cardIds: [card.id] }; label = card.title; key = [botId, 'card', card.id]
      } else {
        const { root, category } = folder()
        scope = { tags: [categoryTag(root, category)] }; label = category; key = [botId, root, category]
      }
      const id = `claim_${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24)}`
      return changeClaim(botId, () => putClaim(kb.db, { id, botId, label, scope }))
    }
    case 'claims': { const id = bot(); return { claims: listClaims(kb.db, id), status: botStats(kb, id) } }
    case 'unclaim': {
      const id = bot(), claimId = field(body.id, 'Claim ID', 200)
      if (!listClaims(kb.db, id).some(row => row.id === claimId)) throw invalid('Claim not found for this Bot')
      return { removed: changeClaim(id, () => deleteClaim(kb.db, claimId)) }
    }
    case 'sync': return syncBot(kb, bot())
    case 'drafts': {
      const offset = pageOffset(body.offset)
      const total = kb.db.prepare("SELECT count(*) AS n FROM drafts WHERE status = 'pending'").get().n
      const items = kb.db.prepare("SELECT * FROM drafts WHERE status = 'pending' ORDER BY created DESC LIMIT 25 OFFSET ?").all(offset)
      return { total, items }
    }
    case 'preview-markdown': return await previewMarkdown(kb, body)
    case 'approve-markdown': {
      const id = field(body.id, 'Draft ID', 200)
      return await publishMarkdown(kb, { ...body, id }, { beforePublish: beforeMarkdown, onCommit: commitMarkdown })
    }
    case 'approve': {
      const title = field(body.title, 'Title', 200), text = field(body.text, 'Lesson', 20000)
      const tags = Array.isArray(body.tags) ? body.tags.map(tag => field(tag, 'Tag', 100)) : []
      if (tags.length > 20) throw invalid('At most 20 tags are allowed')
      return approveDraft(kb.db, field(body.id, 'Draft ID', 200), { title, text, tags })
    }
    case 'reject': {
      const id = field(body.id, 'Draft ID', 200)
      if (kb.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(`draft_markdown:${id}`)) throw invalid('A Markdown publication may have written this file; retry it unchanged before rejecting')
      return rejectDraft(kb.db, id)
    }
    case 'lessons': {
      const offset = pageOffset(body.offset)
      const total = kb.db.prepare("SELECT count(*) AS n FROM cards WHERE kind = 'note' AND deleted = 0").get().n
      const items = kb.db.prepare("SELECT id, title, source FROM cards WHERE kind = 'note' AND deleted = 0 ORDER BY updated DESC LIMIT 100 OFFSET ?").all(offset)
      return { total, items }
    }
    default: throw invalid('Unknown knowledge operation')
  }
}
