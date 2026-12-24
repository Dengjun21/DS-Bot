#!/usr/bin/env node
// Runs locally, against a labelled dataset. The owner's store is never opened.
import { createProvider } from '../src/host/knowledge/embed.js'
import { DEFAULT_SETTINGS, evaluateKnowledge, loadEvaluationDataset, validateSettings } from '../src/host/knowledge/evaluate.js'

const usage = 'Usage: npm run embed:evaluate -- --dataset /path/to/labelled.json [--k 5] [--settings 1200:200,2400:400]'
try {
  const args = process.argv.slice(2)
  const opts = {}
  for (let i = 0; i < args.length; i += 2) {
    if (!['--dataset', '--k', '--settings'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || opts[args[i]]) throw new Error(usage)
    opts[args[i]] = args[i + 1]
  }
  if (!opts['--dataset']) throw new Error(usage)
  const k = opts['--k'] === undefined ? 5 : Number(opts['--k'])
  if (!Number.isSafeInteger(k) || k < 1 || k > 20) throw new Error('k must be an integer from 1 to 20')
  const settings = opts['--settings'] === undefined ? DEFAULT_SETTINGS : opts['--settings'].split(',').map(value => {
    if (!/^\d+:\d+$/.test(value)) throw new Error('Settings must be comma-separated size:overlap pairs')
    const [size, overlap] = value.split(':').map(Number)
    return { size, overlap }
  })
  validateSettings(settings, k)
  const dataset = await loadEvaluationDataset(opts['--dataset'])
  console.error(`Loaded ${dataset.documents.length} documents and ${dataset.queries.length} labelled queries. Loading the model; it may download weights.`)
  const provider = await createProvider()
  const report = await evaluateKnowledge(dataset, { provider, settings, k, onProgress: event => {
    if (event.stage === 'setting') console.error(`Evaluating ${event.size} / ${event.overlap} UTF-16 code units...`)
    else if (event.attempted === event.total) console.error(`Indexed ${event.done} / ${event.total} chunks.`)
  } })
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  console.error(`Evaluation failed: ${error.message}`)
  process.exitCode = 1
}
