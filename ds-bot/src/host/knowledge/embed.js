// Vectors: storage format, similarity, rank fusion, and the models that can
// produce them.
//
// Nothing here downloads anything. A provider is either injected (tests, a
// caller that already owns one) or built from an optional dependency at run
// time; the weights are fetched by that dependency on the machine that runs it.
// Without a provider the plane is lexical, and that is a supported state, not a
// degraded one — vectors re-rank, they do not replace.
import { KnowledgeError } from './errors.js'

/**
 * Models this plane can load, with the numbers that decide whether a machine
 * can afford them. Sizes and dimensions are from the model cards; the timings
 * for EmbeddingGemma 1 are the publishers' CPU figures, and the ones for
 * EmbeddingGemma 2 are not quoted because they have not been measured here.
 */
export const MODELS = Object.freeze({
  'onnx-community/embeddinggemma-2-ONNX': {
    loader: 'pipe',
    loaders: ['pipe', 'onnx'],
    prefix: 'gemma2',
    dim: 768,
    mrl: [768, 512, 256, 128],
    ctx: 8192,
    params: { total: 740_000_000, textOnly: 271_000_000 },
    multimodal: true,
    prefixed: true,
    note: 'Google EmbeddingGemma 2, multimodal (text, image, audio, video), 100+ languages, Apache-2.0. Text-only 271M when the vision and audio configs are dropped.',
  },
  'onnx-community/embeddinggemma-300m-ONNX': {
    loader: 'gemma',
    prefix: null,
    dim: 768,
    mrl: [768, 512, 256, 128],
    ctx: 2048,
    params: { total: 300_000_000 },
    prefixed: false,
    note: 'EmbeddingGemma 1, 300M, text only, 100+ languages. CPU on a board: 110–450 ms per query, 750 MB – 1.5 GB peak.',
  },
  'Xenova/multilingual-e5-small': {
    loader: 'pipe',
    prefix: 'e5',
    dim: 384,
    ctx: 512,
    params: { total: 118_000_000 },
    prefixed: true,
    note: 'Much cheaper on CPU (10–25 ms per query). Lower quality than either Gemma.',
  },
})

export const DEFAULT_MODEL = 'onnx-community/embeddinggemma-2-ONNX'

/**
 * Text prefixes a model was trained with, keyed by style. Omitting them does not
 * break anything — it returns worse vectors, which is the hardest kind of fault
 * to notice, so each model names its style and the formatter is applied for you.
 */
const PREFIXES = Object.freeze({
  gemma2: (kind, { text = '', title = '' } = {}) => (kind === 'query'
    ? `task: search result | query: ${text}`
    : `title: ${title || 'none'} | text: ${text}`),
  e5: (kind, { text = '' } = {}) => (kind === 'query' ? `query: ${text}` : `passage: ${text}`),
})

export const prefixOf = (kind, payload = {}, style = 'gemma2') => {
  const value = typeof payload === 'string' ? { text: payload } : payload
  const format = PREFIXES[style]
  return format ? format(kind, value) : value.text
}

/**
 * Resolve a model id to something loaded on demand. An unknown id is allowed —
 * it is assumed to be a `feature-extraction` checkpoint — because the set of
 * models worth trying is larger than the set worth hard-coding.
 */
export function resolveSpec(model, { loader, dim, textOnly = false } = {}) {
  const spec = MODELS[model]
  // A multimodal model has two loaders: the simple pipeline, which loads every
  // encoder, and AutoModel with the unused towers dropped. Text-only is the
  // cheaper one and is opt-in, because the simple path is the one that is known
  // to work as documented.
  const picked = loader ?? (textOnly && spec?.loaders?.includes('onnx') ? 'onnx' : spec?.loader)
  if (spec) return { model, loader: picked, dim: dim ?? spec.dim, spec }
  if (!picked) return { model, loader: 'pipe', dim: dim ?? 0, spec: null }
  if (dim === undefined) throw new KnowledgeError(`model ${model} is not known; pass its dimension`, 400)
  return { model, loader: picked, dim, spec: null }
}

/** A vector as one Buffer: float32, 4 bytes per dimension. */
export const encodeVector = (values) => Buffer.from(Float32Array.from(values).buffer)

export const decodeVector = (blob) => {
  if (!blob) return null
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const copy = new Uint8Array(buffer.byteLength)
  copy.set(buffer)
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4)
}

/** Cosine similarity. Vectors are L2-normalised, so this is a dot product. */
export function cosine(a, b) {
  if (!a || !b) return 0
  const size = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < size; i++) sum += a[i] * b[i]
  return sum
}

/**
 * Matryoshka truncation: keep the leading dimensions and renormalise. 256 of
 * 768 keeps almost all the quality at a third of the storage, which matters
 * more than it sounds when every chunk carries a vector.
 */
export function truncateVector(vector, dim) {
  if (!dim || dim >= vector.length) return vector
  const cut = vector.slice(0, dim)
  let norm = 0
  for (const value of cut) norm += value * value
  norm = Math.sqrt(norm)
  if (norm === 0) return cut
  for (let i = 0; i < cut.length; i++) cut[i] /= norm
  return cut
}

/**
 * Reciprocal rank fusion: two lists in, one out, no scores to normalise. BM25
 * and cosine live on different scales, so ranks are the only honest meeting
 * point between them.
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

// ---------------------------------------------------------------- loaders

const loaders = {
  /** EmbeddingGemma 1 through a package that wraps the ONNX export. */
  async gemma({ model, dtype, device = 'cpu', modelPath }) {
    let GemmaEmbedding
    try {
      ({ GemmaEmbedding } = await import('@kessler/gemma-embedding'))
    } catch {
      throw new KnowledgeError('@kessler/gemma-embedding is not installed; `npm install @kessler/gemma-embedding`', 501)
    }
    const engine = new GemmaEmbedding({ model, dtype, device, ...(modelPath ? { modelPath } : {}) })
    return {
      async run(texts) {
        const out = []
        for (const text of texts) out.push(Float32Array.from(await engine.embed(text)))
        return out
      },
    }
  },

  /**
   * EmbeddingGemma 2 (multimodal) with the vision and audio towers left out.
   * The text backbone is 271M of the 740M; the feature-extraction pipeline
   * would load all of it, so this goes through AutoModel directly.
   */
  async onnx({ model, dtype = 'q4', device = 'cpu' }) {
    let AutoConfig, AutoModel, AutoTokenizer
    try {
      ({ AutoConfig, AutoModel, AutoTokenizer } = await import('@huggingface/transformers'))
    } catch {
      throw new KnowledgeError('@huggingface/transformers is not installed; `npm install @huggingface/transformers`', 501)
    }
    const config = await AutoConfig.from_pretrained(model)
    config.vision_config = null
    config.audio_config = null
    const net = await AutoModel.from_pretrained(model, { config, dtype, device })
    const tokenizer = await AutoTokenizer.from_pretrained(model)
    return {
      async run(texts) {
        const out = []
        for (const text of texts) {
          const { sentence_embedding: sentence } = await net(await tokenizer([text]))
          out.push(Float32Array.from(sentence.data))
        }
        return out
      },
    }
  },

  /** Anything with a feature-extraction head, which is most ONNX exports. */
  async pipe({ model, dtype = 'q8', device = 'cpu', onProgress, cacheDir }) {
    let pipeline
    try {
      ({ pipeline } = await import('@huggingface/transformers'))
    } catch {
      throw new KnowledgeError('@huggingface/transformers is not installed; `npm install @huggingface/transformers`', 501)
    }
    const extract = await pipeline('feature-extraction', model, { dtype, device, ...(cacheDir ? { cache_dir: cacheDir } : {}), ...(onProgress ? { progress_callback: onProgress } : {}) })
    return {
      async run(texts) {
        const out = []
        for (const text of texts) {
          const result = await extract(text, { pooling: 'mean', normalize: true })
          out.push(Float32Array.from(result.data))
        }
        return out
      },
    }
  },
}

/**
 * Build a provider. The model is fetched by the dependency, on first use, on
 * the machine that runs it — never at build time, never in this repository.
 */
export async function createProvider({ model = DEFAULT_MODEL, loader, dim, dtype, device = 'cpu', modelPath, textOnly = false, onProgress, cacheDir } = {}) {
  const spec = resolveSpec(model, { loader, dim, textOnly })
  const load = loaders[spec.loader]
  if (!load) throw new KnowledgeError(`unknown loader: ${spec.loader}`, 400)
  const engine = await load({ model, dtype, device, modelPath, onProgress, cacheDir })
  const style = spec.spec?.prefix ?? null
  const cut = spec.dim || 0
  return {
    name: `${spec.loader}:${model}${cut ? `@${cut}` : ''}`,
    model,
    loader: spec.loader,
    dim: cut,
    format: style ? (kind, payload) => prefixOf(kind, payload, style) : null,
    async embed(texts, { kind = 'document' } = {}) {
      const prepared = texts.map(text => (engine.format ? engine.format(kind, typeof text === 'string' ? { text } : text) : (typeof text === 'string' ? text : text.text)))
      const vectors = await engine.run(prepared)
      const shaped = cut ? vectors.map(vector => truncateVector(vector, cut)) : vectors
      if (!this.dim && shaped[0]) this.dim = shaped[0].length
      return shaped
    },
  }
}

/** Index a chunk or a query the way a provider expects, titles included. */
export const inputOf = (provider, kind, payload) => {
  if (!provider?.format) return typeof payload === 'string' ? payload : payload.text
  return provider.format(kind, typeof payload === 'string' ? { text: payload } : payload)
}
