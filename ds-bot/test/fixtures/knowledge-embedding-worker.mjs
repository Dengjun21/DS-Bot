// Test-only replacement for the native inference worker. It never loads weights.
import { DEFAULT_PROVIDER_NAME } from '../../src/host/knowledge/worker-provider.js'
process.on('message', message => {
  if (message.texts.some(text => text.includes('crash'))) process.exit(7)
  if (message.texts.some(text => text.includes('failure'))) { if (process.connected) process.send({ id: message.id, error: 'model failed' }); return }
  if (message.texts.some(text => text.includes('hang'))) return
  const vectors = message.texts.map(() => [1, ...Array(767).fill(0)])
  if (process.connected) process.send({ id: message.id, name: DEFAULT_PROVIDER_NAME, vectors })
})
process.on('disconnect', () => process.exit(0))
