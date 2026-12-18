// A local HTTP server for the knowledge plane, so an agent that is not DS Bot
// can read the same store DS Bot writes to.
//
// Loopback only, bearer token from `knowledge/token` (created on first run).
// Run it standalone: `node src/host/knowledge/server.js --home <install dir>`.
// To mount the same routes inside another server, use `handleRequest` instead.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { handleRequest } from './api.js'
import { createProvider } from './embed.js'
import { openKnowledge } from './store.js'

const MAX_BODY = 8 * 1024 * 1024

export const tokenOf = (home) => {
  const dir = join(home, 'knowledge')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'token')
  if (!existsSync(path)) writeFileSync(path, randomBytes(24).toString('hex'), { mode: 0o600 })
  return readFileSync(path, 'utf8').trim()
}

const readBody = req => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > MAX_BODY) {
      reject(new Error('body too large'))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (!raw) return resolve(null)
    try {
      resolve(JSON.parse(raw))
    } catch {
      reject(new Error('body is not JSON'))
    }
  })
  req.on('error', reject)
})

/** Start the server. Resolves with the address it bound to. */
export async function serve({ home, port = 7861, host = '127.0.0.1', expectedToken, embedding } = {}) {
  if (!home) throw new Error('home is required')
  // A model, when asked for, is loaded once and shared by every request. The
  // weights are fetched by the dependency on first use, on this machine.
  const embed = embedding ? await createProvider(embedding) : null
  const kb = await openKnowledge(home, { embed })
  const token = expectedToken ?? tokenOf(home)
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status, body) => {
      const payload = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    }
    let body = null
    try {
      body = req.method === 'GET' || req.method === 'DELETE' ? null : await readBody(req)
    } catch (error) {
      send(400, { ok: false, error: error.message })
      return
    }
    const header = String(req.headers.authorization ?? '')
    const answer = await handleRequest(kb, {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      token: header.startsWith('Bearer ') ? header.slice(7) : '',
      expectedToken: token,
    })
    send(answer.status, answer.body)
  })
  await new Promise((resolve) => server.listen(port, host, resolve))
  const address = server.address()
  return {
    kb,
    token,
    port: address.port,
    url: `http://${host}:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => { kb.close(); resolve() })),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const at = args.indexOf(`--${name}`)
    return at >= 0 ? args[at + 1] : undefined
  }
  const home = flag('home') ?? process.cwd()
  const port = Number(flag('port') ?? 7861)
  const model = flag('embed')
  const started = await serve({ home, port, embedding: model ? { model } : undefined })
  console.log(`knowledge plane on ${started.url}`)
  console.log(`token: ${started.token}`)
  console.log(`openapi: ${started.url}/v1/openapi.json`)
  if (model) console.log(`embedding: ${model}`)
}
