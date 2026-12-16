#!/usr/bin/env node
// Load an embedding model and prove it works, before trusting a whole knowledge
// base to it. Prints dimensions, timings, and whether a real question ranks the
// right passage first.
//
//   npm run embed:check
//   npm run embed:check -- --model Xenova/multilingual-e5-small
//   npm run embed:check -- --dim 256 --text-only
//
// Exit codes: 0 pass, 1 the model answered wrongly, 2 it could not be loaded.
import { cosine, createProvider } from '../src/host/knowledge/embed.js'

const args = process.argv.slice(2)
const flag = (name) => {
  const at = args.indexOf(`--${name}`)
  if (at < 0) return undefined
  const next = args[at + 1]
  return next && !next.startsWith('--') ? next : true
}

const DOCS = [
  { title: 'Refunds', text: 'Refunds are issued within three days of the request.' },
  { title: 'Parking', text: 'Visitor parking is behind the building, past the gate.' },
  { title: 'Hours', text: 'The office opens at nine and closes at six.' },
]
const QUESTION = 'how long until I get my money back'
const EXPECTED = 'Refunds'

const ms = (start) => `${Date.now() - start} ms`

let provider
const started = Date.now()
try {
  provider = await createProvider({
    model: flag('model') || undefined,
    dim: flag('dim') ? Number(flag('dim')) : undefined,
    dtype: flag('dtype') || undefined,
    device: flag('device') || undefined,
    textOnly: flag('text-only') === true,
  })
} catch (error) {
  console.error(`could not load the model: ${error.message}`)
  if (error.status === 501) {
    console.error('install it first:  npm install @huggingface/transformers')
  }
  process.exit(2)
}
console.log(`model    ${provider.model}`)
console.log(`loader   ${provider.loader}`)
console.log(`loaded   ${ms(started)}`)
console.log(`prefixes ${provider.format ? 'yes' : 'none'}`)

const documentInputs = DOCS.map(doc => (provider.format ? provider.format('document', doc) : doc.text))
const queryInput = provider.format ? provider.format('query', { text: QUESTION }) : QUESTION

const embeddingStart = Date.now()
const documentVectors = await provider.embed(documentInputs, { kind: 'document' })
const documentMs = Date.now() - embeddingStart
const queryStart = Date.now()
const [queryVector] = await provider.embed([queryInput], { kind: 'query' })
const queryMs = Date.now() - queryStart

console.log(`dim      ${queryVector?.length ?? 0}${provider.dim ? '' : ' (inferred)'}`)
console.log(`documents ${DOCS.length} in ${documentMs} ms (${Math.round(documentMs / DOCS.length)} ms each)`)
console.log(`query    ${queryMs} ms`)
console.log('')

const ranked = DOCS.map((doc, i) => ({ title: doc.title, score: cosine(queryVector, documentVectors[i]) }))
  .sort((a, b) => b.score - a.score)
for (const row of ranked) console.log(`  ${row.score.toFixed(3)}  ${row.title}`)

const problems = []
if (ranked[0].title !== EXPECTED) problems.push(`expected "${EXPECTED}" first, got "${ranked[0].title}"`)
if (!queryVector || queryVector.length === 0) problems.push('the model returned an empty vector')
const norm = Math.hypot(...(queryVector ?? []))
if (norm > 0 && Math.abs(norm - 1) > 0.05) problems.push(`vector is not normalised (norm ${norm.toFixed(3)}); similarity will still rank, but storage expects unit vectors`)

console.log('')
if (problems.length > 0) {
  for (const problem of problems) console.error(`FAIL  ${problem}`)
  process.exit(1)
}
console.log(`PASS  "${EXPECTED}" ranked first out of ${DOCS.length}`)
console.log(`      ${queryMs} ms per query on this machine`)
