// Model inference lives outside the DS Bot host: a native runtime crash must
// not take the team down with it. This process is started only on first use.
import { createProvider } from './embed.js'

let providerPromise
let queue = Promise.resolve()
const provider = id => {
  providerPromise ??= createProvider({ cacheDir: process.argv[2], onProgress: event => {
    if (!process.connected) return
    const progress = {
      status: typeof event?.status === 'string' ? event.status.slice(0, 40) : '',
      file: typeof event?.file === 'string' ? event.file.slice(0, 200) : '',
      loaded: Number.isFinite(event?.loaded) && event.loaded >= 0 ? event.loaded : null,
      total: Number.isFinite(event?.total) && event.total > 0 ? event.total : null,
    }
    process.send({ id, progress })
  } })
  return providerPromise
}

process.on('message', message => {
  if (!message || message.type !== 'embed' || !Number.isSafeInteger(message.id)) return
  queue = queue.then(async () => {
    try {
      const model = await provider(message.id)
      const vectors = await model.embed(message.texts, { kind: message.kind })
      if (process.connected) process.send({ id: message.id, name: model.name, vectors: vectors.map(vector => Array.from(vector)) })
    } catch {
      if (process.connected) process.send({ id: message.id, error: 'Embedding model failed to load or run. Check the model installation and cache.' })
    }
  })
})
process.on('disconnect', () => process.exit(0))
