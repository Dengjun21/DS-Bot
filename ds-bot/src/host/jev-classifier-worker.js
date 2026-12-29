// Inference process for the tiny CPU-only Jev classifier. The host starts this
// worker lazily, only after the group watchdog has found no durable work/wait.
let generatorPromise
let queue = Promise.resolve()

const generator = () => {
  generatorPromise ??= import('@huggingface/transformers').then(({ pipeline }) => (
    pipeline('text2text-generation', 'Xenova/flan-t5-small', { device: 'cpu', dtype: 'q8' })
  )).catch(error => {
    generatorPromise = undefined
    throw error
  })
  return generatorPromise
}

process.on('message', message => {
  if (!message || message.type !== 'classify' || !Number.isSafeInteger(message.id) || typeof message.prompt !== 'string') return
  queue = queue.then(async () => {
    try {
      const model = await generator()
      const result = await model(message.prompt.slice(0, 9000), { max_new_tokens: 128, do_sample: false })
      const raw = Array.isArray(result) ? result[0]?.generated_text : undefined
      if (process.connected) process.send({ id: message.id, raw: typeof raw === 'string' ? raw : '' })
    } catch (error) {
      if (process.connected) process.send({ id: message.id, error: String(error?.message ?? error).slice(0, 300) })
    }
  })
})

process.on('disconnect', () => process.exit(0))
