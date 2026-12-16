// Vectors: how one is stored, how two are compared, how two rankings are fused,
// and how a model is loaded when one is installed.
//
// Nothing here downloads anything. A provider is either injected (tests, a
// caller that already has one) or created on demand from an optional dependency
// that is looked up at run time. Without a provider every other part of the
// plane still works — lexical search is not a fallback, it is the baseline, and
// vectors re-rank it.
import { KnowledgeError } from './store.js'

/**
 * Models this plane knows how to load, with the numbers that decide whether a
 * machine can afford them. `perQuery` and `ram` are measured by the model
 * publishers on CPU, not estimated here.
 */
export const MODELS = Object.freeze({
  'onnx-community/embeddinggemma-300m-ONNX': {
    dim: 768,
    approxMB: 300,
    perQuery: '110–450 ms',
    ram: '750 MB – 1.5 GB peak',
    note: 'Google EmbeddingGemma, 300M parameters, 100+ languages, 2048-token context',
  },
  'Xenova/multilingual-e5-small': {
    dim: 384,
    approxMB: 118,
    perQuery: '10–25 ms',
    ram: '~250 MB',
    note: 'much cheaper on CPU; prefixes "query: " / "passage: " are part of the model',
  },
})

export const DEFAULT_MODEL = 'onnx-community/embeddinggemma-300m-ONNX'

/** A vector as one Buffer: float32, 4 bytes per dimension. */
export const encodeVector = (values) => Buffer.from(Float32Array.from(values).buffer)

export const decodeVector = (blob) => {
  if (!blob) return null
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const copy = new Uint8Array(buffer.byteLength)
  copy.set(buffer)
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4)
}

/** Cosine similarity. Both sides are stored L2-normalised, so this is a dot product. */
export function cosine(a, b) {
  if (!a || !b) return 0
  const size = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < size; i++) sum += a[i] * b[i]
  return sum
}

/**
 * Reciprocal rank fusion: two lists in, one list out, no scores to normalise.
 * BM25 and cosine live on different scales, so ranks are the only honest place
 * to combine them.
 */
export function fuseRRF(lists, { k = 60 } = {}) {
  const merged = new Map()
  lists.filter(Boolean).forEach((list) => {
    list.forEach((row, rank) => {
      const key = row.id ?? row.card_id
      const entry = merged.get(key) ?? { key, row, score: 0, seen: 0 }
      entry.score += 1 / (k + rank + 1)
      entry.seen += 1
      if (rank === 0) entry.row = row
      merged.set(key, entry)
    })
  })
  return [...merged.values()].sort((a, b) => b.score - a.score || b.seen - a.seen)
}

const gemmaProvider = async ({ model, dtype, device, modelPath }) => {
  let GemmaEmbedding
  try {
    ({ GemmaEmbedding } = await import('@kessler/gemma-embedding'))
  } catch {
    throw new KnowledgeError('@kessler/gemma-embedding is not installed; run `npm install @kessler/gemma-embedding` or pass a provider in', 501)
  }
  const engine = new GemmaEmbedding({ model, dtype, device, ...(modelPath ? { modelPath } : {}) })
  const spec = MODELS[model] ?? { dim: 768 }
  return {
    name: `gemma:${model}`,
    dim: spec.dim,
    async embed(texts, { kind = 'document' } = {}) {
      const out = []
      for (const text of texts) out.push(Float32Array.from(await engine.embed(text, kind === 'query' ? 'query' : 'document')))
      return out
    },
  }
}

const transformersProvider = async ({ model, dtype = 'q8' }) => {
  let pipeline
  try {
    ({ pipeline } = await import('@huggingface/transformers'))
  } catch {
    throw new KnowledgeError('@huggingface/transformers is not installed; run `npm install @huggingface/transformers`', 501)
  }
  const extract = await pipeline('feature-extraction', model, { dtype })
  const spec = MODELS[model] ?? { dim: 384 }
  const prefix = kind => (kind === 'query' ? 'query: ' : 'passage: ')
  return {
    name: `transformers:${model}`,
    dim: spec.dim,
    async embed(texts, { kind = 'document' } = {}) {
      const out = []
      for (const text of texts) {
        const result = await extract(prefix(kind) + text, { pooling: 'mean', normalize: true })
        out.push(Float32Array.from(result.data))
      }
      return out
    },
  }
}

/**
 * Build a provider. The model is fetched by the dependency, on first use, from
 * the machine that runs it — never from here, and never bundled in the repo.
 */
export async function createProvider({ model = DEFAULT_MODEL, dtype, device = 'cpu', modelPath } = {}) {
  if (!MODELS[model]) throw new KnowledgeError(`unknown embedding model: ${model}`, 400)
  return model.includes('gemma') && !modelPath
    ? gemmaProvider({ model, dtype, device, modelPath })
    : transformersProvider({ model, dtype })
}
