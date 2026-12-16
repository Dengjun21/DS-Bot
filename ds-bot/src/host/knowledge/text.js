// Text plumbing for the knowledge plane: chunking, and a CJK token form that
// FTS5 can actually match.
//
// FTS5's trigram tokenizer needs three characters to match anything, so a
// two-character Chinese word — the most common kind — finds nothing. The
// chat index works around this by falling back to LIKE scans. Here the work is
// done once, on write: every CJK run is stored as its characters *and* its
// bigrams, so a query for 项目 is the tokens 项, 目 and 项目, which unicode61
// matches as a phrase of intersecting tokens.
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g

export const hasCjk = text => CJK.test(String(text ?? ''))
export const CHUNK = 1200
export const OVERLAP = 200

/**
 * A searchable form of `text`: CJK runs are spaced into characters plus
 * adjacent-character bigrams; everything else is left alone for unicode61.
 * Returns '' when the text holds no CJK, so ASCII documents are not indexed twice.
 */
export function cjkTokens(text) {
  const source = String(text ?? '')
  CJK.lastIndex = 0
  if (!CJK.test(source)) return ''
  CJK.lastIndex = 0
  return source.replace(CJK, (run) => {
    const chars = [...run]
    const parts = [...chars]
    for (let i = 0; i < chars.length - 1; i++) parts.push(chars[i] + chars[i + 1])
    return ` ${parts.join(' ')} `
  })
}

/** The FTS5 query for a two-character-or-shorter CJK question. */
export function bigramQuery(text) {
  const tokens = [...new Set(cjkTokens(text).split(/\s+/).filter(Boolean))]
  return tokens.length === 0 ? null : tokens.map(token => `"${token}"`).join(' AND ')
}

/** Phrases for the trigram table: CJK runs and ASCII words, quoted. */
export function phrasesOf(text) {
  const source = String(text ?? '')
  const out = []
  for (const run of source.match(CJK) ?? []) out.push(`"${run}"`)
  for (const word of source.replace(CJK, ' ').toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? []) out.push(`"${word}"`)
  return [...new Set(out)]
}

/**
 * Split text into overlapping chunks on paragraph boundaries where possible.
 * One chunk is one row, one retrieved unit, one thing a Bot reads.
 */
export function chunksOf(text, { size = CHUNK, overlap = OVERLAP } = {}) {
  const source = String(text ?? '').trim()
  if (source.length <= size) return source ? [source] : []
  const out = []
  let start = 0
  while (start < source.length) {
    let end = Math.min(start + size, source.length)
    if (end < source.length) {
      const para = source.lastIndexOf('\n\n', end)
      const line = source.lastIndexOf('\n', end)
      const stop = para > start + size / 2 ? para : line > start + size / 2 ? line : -1
      if (stop > 0) end = stop
    }
    out.push(source.slice(start, end).trim())
    if (end >= source.length) break
    start = Math.max(end - overlap, start + 1)
  }
  return out.filter(Boolean)
}
