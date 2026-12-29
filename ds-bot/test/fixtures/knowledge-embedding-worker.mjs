// Test-only replacement for the native inference worker. It never loads weights.
import { DEFAULT_PROVIDER_NAME } from '../../src/host/knowledge/worker-provider.js'
process.on('message', message => {
  if (message.texts.some(text => text.includes('crash'))) process.exit(7)
  if (message.texts.some(text => text.includes('failure'))) { if (process.connected) process.send({ id: message.id, error: 'model failed' }); return }
  if (message.texts.some(text => text.includes('hang'))) return
  if (message.texts.some(text => text.includes('slow-setup') || text.includes('queued-during-setup'))) {
    setTimeout(() => { if (process.connected) process.send({ id: message.id, name: DEFAULT_PROVIDER_NAME, vectors: message.texts.map(() => [1, ...Array(767).fill(0)]) }) }, 200)
    return
  }
  if (message.texts.some(text => text.includes('check-cache')) && process.connected) process.send({ id: message.id, progress: { status: 'cache', file: process.argv[2] } })
  if (message.texts.some(text => text.includes('progress')) && process.connected) process.send({ id: message.id, progress: { status: 'progress', file: 'weights', loaded: 50, total: 100 } })
  const vectors = message.texts.map(() => [1, ...Array(767).fill(0)])
  if (process.connected) process.send({ id: message.id, name: DEFAULT_PROVIDER_NAME, vectors })
})
process.on('disconnect', () => process.exit(0))
