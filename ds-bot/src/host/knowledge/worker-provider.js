// Lazy IPC adapter for the default model. No model downloads or subprocesses
// occur until the owner enables embeddings and a vector query actually needs it.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MODEL, prefixOf } from './embed.js'

export const DEFAULT_PROVIDER_NAME = `pipe:${DEFAULT_MODEL}@768`
const WORKER = fileURLToPath(new URL('./embedding-worker.js', import.meta.url))

export function createWorkerProvider({ workerPath = WORKER, timeoutMs = 300_000, cacheDir } = {}) {
  let child = null, closed = false, sequence = 0
  const pending = new Map()
  const rejectAll = (error, worker = null) => {
    for (const [id, item] of pending) {
      if (worker && item.worker !== worker) continue
      clearTimeout(item.timer)
      pending.delete(id)
      item.reject(error)
    }
  }
  function start() {
    if (closed) throw new Error('Embedding worker is closed')
    if (child) return child
    const running = fork(workerPath, cacheDir ? [cacheDir] : [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
      // Electron's executable must be told to run a Node child script.
      env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
    })
    child = running
    running.on('message', message => {
      const item = pending.get(message?.id)
      if (!item || item.worker !== running) return
      if (message.progress && typeof message.progress === 'object') {
        try { item.onProgress?.(message.progress) } catch { /* Progress listeners cannot interrupt inference. */ }
        return
      }
      pending.delete(message.id)
      clearTimeout(item.timer)
      if (message.error) {
        // A failed model load leaves the child provider promise rejected. Kill
        // that child so an explicit retry can really start a fresh process.
        if (child === running) child = null
        running.kill()
        item.reject(new Error(message.error))
        rejectAll(new Error('Embedding worker restarted after a failure'), running)
        return
      }
      if (message.name !== DEFAULT_PROVIDER_NAME || !Array.isArray(message.vectors) || message.vectors.length !== item.count || !message.vectors.every(vector => Array.isArray(vector) && vector.length === 768 && vector.every(Number.isFinite))) {
        return item.reject(new Error('Embedding worker returned an incompatible model or invalid output'))
      }
      item.resolve(message.vectors.map(vector => Float32Array.from(vector)))
    })
    running.on('error', error => {
      if (child === running) child = null
      rejectAll(new Error(`Embedding worker failed to start: ${error.code || 'unknown error'}`), running)
    })
    running.on('exit', (code, signal) => {
      if (child === running) child = null
      rejectAll(new Error(`Embedding worker exited (${signal || `code ${code}`})`), running)
    })
    return running
  }
  return {
    name: DEFAULT_PROVIDER_NAME,
    dim: 768,
    format: prefixOf,
    async embed(texts, { kind = 'query', onProgress, timeoutMs: requestTimeoutMs = timeoutMs, preparing = false } = {}) {
      const running = start()
      // Requests queued behind first-time setup must not kill a slow download
      // using the shorter normal inference timeout.
      let effectiveTimeout = requestTimeoutMs
      for (const item of pending.values()) {
        if (item.preparing && item.worker === running) effectiveTimeout = Math.max(effectiveTimeout, item.timeoutMs)
      }
      return new Promise((resolve, reject) => {
        const id = ++sequence
        const timer = setTimeout(() => {
          if (child === running) child = null
          running.kill()
          rejectAll(new Error('Embedding worker timed out'), running)
        }, effectiveTimeout)
        pending.set(id, { resolve, reject, timer, worker: running, count: texts.length, onProgress, preparing, timeoutMs: effectiveTimeout })
        try {
          running.send({ type: 'embed', id, texts, kind }, error => {
            if (!error || !pending.has(id)) return
            const item = pending.get(id)
            pending.delete(id)
            clearTimeout(item.timer)
            item.reject(new Error('Could not send work to embedding worker'))
          })
        } catch {
          const item = pending.get(id)
          if (item) { pending.delete(id); clearTimeout(item.timer); item.reject(new Error('Could not send work to embedding worker')) }
        }
      })
    },
    close() {
      closed = true
      rejectAll(new Error('Embedding worker was stopped'))
      const running = child
      child = null
      if (running) running.kill()
    },
  }
}
