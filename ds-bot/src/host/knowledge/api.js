// The HTTP surface of the knowledge plane, as pure functions.
//
// Nothing here opens a socket: `handleRequest` takes a method, a path and a body
// and returns a status and a JSON body, so the same routes can be mounted into
// DS Bot's own server, run standalone for a local agent, or wrapped as MCP tools
// later with no change. That is the whole point of the split — the local
// implementation and the future remote one answer the same protocol.
import {
  KnowledgeError,
  approveDraft,
  claimCards,
  botSearch,
  botStats,
  deleteCard,
  deleteClaim,
  getCard,
  listCards,
  listClaims,
  listDrafts,
  putCard,
  putClaim,
  putDraft,
  rejectDraft,
  embedPending,
  embedStats,
  stats,
  syncBot,
} from './store.js'
import { DEFAULT_MODEL, MODELS } from './embed.js'
import { searchCards } from './search.js'

export const API_VERSION = 'v1'

const json = (status, body) => ({ status, body })

/** Versioned, machine-readable description — what a future agent reads first. */
export const openApiDocument = () => ({
  openapi: '3.0.3',
  info: { title: 'DS Bot knowledge plane', version: API_VERSION, description: 'Local knowledge store, per-Bot copies, and a human-approved draft queue.' },
  servers: [{ url: `http://127.0.0.1:7861/${API_VERSION}` }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    schemas: {
      Card: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string' }, text: { type: 'string' }, source: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, version: { type: 'integer' } } },
      Claim: { type: 'object', properties: { id: { type: 'string' }, botId: { type: 'string' }, scope: { type: 'object', properties: { cardIds: { type: 'array', items: { type: 'string' } }, kinds: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } }, query: { type: 'string' }, limit: { type: 'integer' } } } } },
      Draft: { type: 'object', properties: { id: { type: 'string' }, botId: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'published', 'rejected'] } } },
      Hit: { type: 'object', properties: { id: { type: 'string' }, card_id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, score: { type: 'number' } } },
    },
  },
  paths: {
    '/health': { get: { summary: 'Counts and schema version', responses: { 200: { description: 'ok' } } } },
    '/cards': {
      get: { summary: 'List or search cards', parameters: [{ name: 'q', in: 'query' }, { name: 'kind', in: 'query' }, { name: 'limit', in: 'query' }] },
      post: { summary: 'Create or update a card', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Card' } } } } },
    },
    '/cards/{id}': { get: { summary: 'One card' }, delete: { summary: 'Tombstone a card' } },
    '/claims': {
      get: { summary: 'Claims, optionally by bot', parameters: [{ name: 'bot', in: 'query' }] },
      post: { summary: 'Create a claim', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Claim' } } } } },
    },
    '/claims/{id}': { delete: { summary: 'Drop a claim' } },
    '/bots/{bot}': { get: { summary: 'Copy size and claim count' } },
    '/bots/{bot}/sync': { post: { summary: 'Rebuild the copy from its claims' } },
    '/embed': { get: { summary: 'Embedding model, and how much of the store has a vector' } },
    '/embed/pending': { post: { summary: 'Embed the chunks that have none yet', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { batch: { type: 'integer' }, limit: { type: 'integer' } } } } } } } },
    '/bots/{bot}/search': { post: { summary: 'Search the copy', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { q: { type: 'string' }, budget: { type: 'integer' } } } } } } } },
    '/drafts': {
      get: { summary: 'Drafts awaiting a person', parameters: [{ name: 'status', in: 'query' }] },
      post: { summary: 'A Bot proposes knowledge', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Draft' } } } } },
    },
    '/drafts/{id}/approve': { post: { summary: 'Publish a draft as a card' } },
    '/drafts/{id}/reject': { post: { summary: 'Decline a draft' } },
  },
})

const routes = [
  { method: 'GET', path: /^\/v1\/health$/, run: ({ kb }) => json(200, { ok: true, ...stats(kb) }) },
  { method: 'GET', path: /^\/v1\/openapi\.json$/, run: () => json(200, openApiDocument()) },

  {
    method: 'GET',
    path: /^\/v1\/cards$/,
    run: ({ kb, query }) => {
      const q = String(query.q ?? '').trim()
      if (!q) return json(200, { ok: true, cards: listCards(kb.db, { kind: String(query.kind ?? ''), limit: query.limit, offset: query.offset }) })
      const cards = searchCardsOf(kb, q, query)
      return json(200, { ok: true, query: q, cards })
    },
  },
  {
    method: 'POST',
    path: /^\/v1\/cards$/,
    run: ({ kb, body }) => json(201, { ok: true, card: putCard(kb.db, body ?? {}) }),
  },
  {
    method: 'GET',
    path: /^\/v1\/cards\/([\w.#-]+)$/,
    run: ({ kb, match }) => {
      const card = getCard(kb.db, match[1])
      return card ? json(200, { ok: true, card }) : json(404, { ok: false, error: 'card not found' })
    },
  },
  {
    method: 'DELETE',
    path: /^\/v1\/cards\/([\w.#-]+)$/,
    run: ({ kb, match }) => (deleteCard(kb.db, match[1])
      ? json(200, { ok: true, deleted: match[1] })
      : json(404, { ok: false, error: 'card not found' })),
  },

  {
    method: 'GET',
    path: /^\/v1\/claims$/,
    run: ({ kb, query }) => json(200, { ok: true, claims: listClaims(kb.db, String(query.bot ?? '')) }),
  },
  {
    method: 'POST',
    path: /^\/v1\/claims$/,
    run: ({ kb, body }) => {
      const claim = putClaim(kb.db, body ?? {})
      return json(201, { ok: true, claim, cards: claimCardsOf(kb, claim) })
    },
  },
  {
    method: 'DELETE',
    path: /^\/v1\/claims\/([\w.-]+)$/,
    run: ({ kb, match }) => (deleteClaim(kb.db, match[1])
      ? json(200, { ok: true, deleted: match[1] })
      : json(404, { ok: false, error: 'claim not found' })),
  },

  {
    method: 'GET',
    path: /^\/v1\/embed$/,
    run: ({ kb }) => json(200, {
      ok: true,
      active: kb.embed ? kb.embed.name : '',
      default: DEFAULT_MODEL,
      models: MODELS,
      ...embedStats(kb.db),
    }),
  },
  {
    method: 'POST',
    path: /^\/v1\/embed\/pending$/,
    run: async ({ kb, body }) => json(200, { ok: true, ...(await embedPending(kb.db, kb.embed, { batch: body?.batch, limit: body?.limit })) }),
  },
  { method: 'GET', path: /^\/v1\/bots\/([\w.-]+)$/, run: ({ kb, match }) => json(200, { ok: true, ...botStats(kb, match[1]) }) },
  { method: 'POST', path: /^\/v1\/bots\/([\w.-]+)\/sync$/, run: ({ kb, match }) => json(200, { ok: true, ...syncBot(kb, match[1]) }) },
  {
    method: 'POST',
    path: /^\/v1\/bots\/([\w.-]+)\/search$/,
    run: async ({ kb, match, body }) => {
      const q = String(body?.q ?? '').trim()
      if (!q) throw new KnowledgeError('q is required')
      const found = await botSearch(kb, match[1], { q, budget: body?.budget, limit: body?.limit, provider: kb.embed })
      return json(200, { ok: true, ...found })
    },
  },

  {
    method: 'GET',
    path: /^\/v1\/drafts$/,
    run: ({ kb, query }) => json(200, { ok: true, drafts: listDrafts(kb.db, { status: String(query.status ?? 'pending') }) }),
  },
  {
    method: 'POST',
    path: /^\/v1\/drafts$/,
    run: ({ kb, body }) => json(201, { ok: true, draft: putDraft(kb.db, body ?? {}) }),
  },
  {
    method: 'POST',
    path: /^\/v1\/drafts\/([\w.-]+)\/approve$/,
    run: ({ kb, match, body }) => json(200, { ok: true, ...approveDraft(kb.db, match[1], body ?? {}) }),
  },
  {
    method: 'POST',
    path: /^\/v1\/drafts\/([\w.-]+)\/reject$/,
    run: ({ kb, match }) => json(200, { ok: true, draft: rejectDraft(kb.db, match[1]) }),
  },
]

// Small adapters so the route table reads without repeating limits.
const searchCardsOf = (kb, q, query) => searchCards(kb.db, q, { limit: Math.min(Number(query.limit) || 20, 50) })
const claimCardsOf = (kb, claim) => claimCards(kb.db, claim.scope ?? {})

/**
 * Answer one request. `expectedToken` comes from the caller (the server reads it
 * from disk); when set, the request must carry it. No token means trusted
 * in-process use, which is how DS Bot itself will call in.
 */
export async function handleRequest(kb, { method = 'GET', path = '/', query = {}, body = null, token = '', expectedToken = '' } = {}) {
  const verb = String(method).toUpperCase()
  const route = routes.find(item => item.method === verb && item.path.test(String(path)))
  if (!route) return json(404, { ok: false, error: 'not found' })
  if (expectedToken && token !== expectedToken) return json(401, { ok: false, error: 'unauthorized' })
  const match = String(path).match(route.path)
  try {
    return await route.run({ kb, query, body, match })
  } catch (error) {
    if (error instanceof KnowledgeError) return json(error.status, { ok: false, error: error.message })
    if (error?.message?.includes('UNIQUE constraint')) return json(409, { ok: false, error: 'already exists' })
    return json(500, { ok: false, error: String(error?.message ?? error) })
  }
}
