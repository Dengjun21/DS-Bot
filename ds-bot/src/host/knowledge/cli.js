#!/usr/bin/env node
// Owner-operated local management. This is not exposed as a Bot tool.
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { categoryTag, importMarkdown, listFolders } from './markdown.js'
import { createProvider } from './embed.js'
import { DEFAULT_PROVIDER_NAME } from './worker-provider.js'
import { approveDraft, botStats, botVectorStats, deleteCard, deleteClaim, embedPending, embedStats, getCard, listClaims, openKnowledge, putClaim, rejectDraft, syncBot } from './store.js'

const usage = `Usage: node src/host/knowledge/cli.js <command> --home <ds-bot-home> [options]
  import  --folder <directory>                       Import Markdown files
  bots                                              List Bot names and IDs
  folders --root <root-id>                          List categories and counts
  files   --root <root-id> --category <path>        List imported files
  claim   --bot <bot-id> --root <root-id> --category <path>  Claim a category (. for root)
  claim   --bot <bot-id> --card <card-id>           Claim a single card
  claims  --bot <bot-id>                            List a Bot's claims
  unclaim --id <claim-id>                           Remove a claim (sync afterward)
  sync    --bot <bot-id>                            Rebuild a Bot's local copy
  status  --bot <bot-id>                            Show Bot copy and vector coverage
  embed-status                                      Show model and vector coverage
  embed   [--limit <1-1000>]                        Index up to 100 chunks by default
  drafts  [--offset <number>]                         List pending proposals (50 per page)
  approve --id <draft-id>                           Publish a proposal to the store
  reject  --id <draft-id>                           Reject a proposal
  remove  --id <card-id>                            Remove a card from future syncs`

export async function run(args, { providerFactory = createProvider, onProgress } = {}) {
  const [command, ...rest] = args
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(usage)
    opts[rest[i].slice(2)] = rest[i + 1]
  }
  const required = name => {
    if (!opts[name]) throw new Error(`--${name} is required\n${usage}`)
    return opts[name]
  }
  const home = required('home')
  const botId = () => {
    const id = required('bot')
    if (!/^[a-z0-9_-][a-z0-9._-]*$/i.test(id)) throw new Error('Invalid Bot ID')
    return id
  }
  const kb = await openKnowledge(home)
  try {
    switch (command) {
      case 'bots': {
        const state = JSON.parse(await readFile(join(home, 'state.json'), 'utf8'))
        return Object.values(state.bots ?? {}).map(bot => ({ id: bot.id, name: bot.name, role: bot.role }))
      }
      case 'import': return await importMarkdown(kb, required('folder'))
      case 'folders': return listFolders(kb, required('root'))
      case 'files': {
        const rootId = required('root'), category = required('category')
        if (!listFolders(kb, rootId).some(folder => folder.category === category)) throw new Error('Category not found in this imported root')
        const tag = categoryTag(rootId, category)
        return kb.db.prepare("SELECT id, title, source, tags FROM cards WHERE kind = 'markdown' AND deleted = 0").all()
          .filter(row => JSON.parse(row.tags).includes(tag))
          .map(({ id, title, source }) => ({ id, title, source }))
      }
      case 'claim': {
        const bot = botId()
        if (opts.card) {
          const card = getCard(kb.db, opts.card)
          if (!card || card.deleted) throw new Error('Card not found')
          const id = `claim_${createHash('sha256').update(JSON.stringify([bot, 'card', card.id])).digest('hex').slice(0, 24)}`
          return putClaim(kb.db, { id, botId: bot, label: card.title, scope: { cardIds: [card.id] } })
        }
        const rootId = required('root'), category = required('category')
        if (!listFolders(kb, rootId).some(folder => folder.category === category)) throw new Error('Category not found in this imported root')
        const id = `claim_${createHash('sha256').update(JSON.stringify([bot, rootId, category])).digest('hex').slice(0, 24)}`
        return putClaim(kb.db, { id, botId: bot, label: category, scope: { tags: [categoryTag(rootId, category)] } })
      }
      case 'claims': return listClaims(kb.db, botId())
      case 'unclaim': return { removed: deleteClaim(kb.db, required('id')) }
      case 'sync': return syncBot(kb, botId())
      case 'status': { const bot = botId(); return { ...botStats(kb, bot), vectors: botVectorStats(kb, bot) } }
      case 'embed-status': return embedStats(kb.db)
      case 'embed': {
        const limit = Number(opts.limit ?? 100)
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Embedding limit must be an integer between 1 and 1000')
        const coverage = embedStats(kb.db)
        if (coverage.embedded > 0 && coverage.model !== DEFAULT_PROVIDER_NAME) throw new Error('The store contains vectors from another or unknown model; choose an explicit migration before indexing.')
        if (coverage.pending === 0) return { ...coverage, processed: 0, ms: 0 }
        onProgress?.({ stage: 'loading' })
        const provider = await providerFactory()
        return await embedPending(kb.db, provider, { limit, onProgress: value => onProgress?.({ stage: 'indexing', ...value }) })
      }
      case 'drafts': {
        const offset = Number(opts.offset ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Offset must be a non-negative integer')
        const total = kb.db.prepare("SELECT count(*) AS n FROM drafts WHERE status = 'pending'").get().n
        const drafts = kb.db.prepare("SELECT * FROM drafts WHERE status = 'pending' ORDER BY created DESC, id DESC LIMIT 50 OFFSET ?").all(offset)
        return { drafts, total, offset, limit: 50 }
      }
      case 'approve': return approveDraft(kb.db, required('id'))
      case 'reject': return rejectDraft(kb.db, required('id'))
      case 'remove': return { removed: deleteCard(kb.db, required('id')) }
      default: throw new Error(usage)
    }
  } finally {
    kb.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const onProgress = event => {
      if (event.stage === 'loading') console.error('Loading the embedding model (this may take time and download files)...')
      else console.error(`Embedded ${event.done} of ${event.total} chunks (${event.attempted} attempted).`)
    }
    console.log(JSON.stringify(await run(process.argv.slice(2), { onProgress }), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
