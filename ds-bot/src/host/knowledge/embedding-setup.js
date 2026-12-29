// Explicit model preparation, separate from background document indexing.
export function createEmbeddingSetup(worker, { allowed = () => true } = {}) {
  let state = { state: 'idle' }
  let closed = false
  const status = () => ({ ...state, ...(state.progress ? { progress: { ...state.progress } } : {}) })
  return {
    status,
    start() {
      if (closed) throw new Error('Knowledge setup has stopped')
      if (!allowed()) throw new Error('DS Bot is read-only')
      if (state.state === 'running' || state.state === 'ready') return status()
      state = { state: 'running' }
      Promise.resolve().then(() => worker.embed(['Knowledge setup check'], {
        kind: 'query',
        // Initial model downloads can take considerably longer than inference.
        timeoutMs: 30 * 60_000,
        preparing: true,
        onProgress(progress) {
          if (closed || state.state !== 'running') return
          state = { state: 'running', progress: {
            status: typeof progress.status === 'string' ? progress.status.slice(0, 40) : '',
            file: typeof progress.file === 'string' ? progress.file.slice(0, 200) : '',
            loaded: Number.isFinite(progress.loaded) && progress.loaded >= 0 ? progress.loaded : null,
            total: Number.isFinite(progress.total) && progress.total > 0 ? progress.total : null,
          } }
        },
      })).then(() => {
        if (!closed) state = { state: 'ready' }
      }, () => {
        if (!closed) state = { state: 'error' }
      })
      return status()
    },
    close() { closed = true },
  }
}
