// Offline registration of the Knowledge entry in a DSH profile patch.
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSeq, parseDocument } from 'yaml'

const ID = 'ds-bot-knowledge'
const NAME = 'ds-bot/knowledge-plugin'
const MAX_BYTES = 2 * 1024 * 1024

function parsePatch(text) {
  const doc = parseDocument(text, { uniqueKeys: true, maxAliasCount: 100 })
  if (doc.errors.length || doc.warnings.length || doc.directives.docEnd) throw new Error('The profile patch uses unsupported or invalid YAML; no changes were made.')
  if (doc.contents === null) return { doc, rows: [] }
  if (!isSeq(doc.contents)) throw new Error('The profile patch must be a YAML list; no changes were made.')
  let rows
  try { rows = doc.toJS({ maxAliasCount: 100 }) } catch { throw new Error('The profile patch could not be read safely; no changes were made.') }
  if (!Array.isArray(rows)) throw new Error('The profile patch must be a YAML list; no changes were made.')
  return { doc, rows }
}

export function addKnowledgeEntry(text) {
  const { doc, rows } = parsePatch(text)
  const entries = rows.flatMap(row => row && typeof row === 'object' && Array.isArray(row.insert) ? [row, ...row.insert] : [row])
  const existing = entries.find(row => row && typeof row === 'object' && row.name === NAME)
  if (existing) {
    const disabled = existing.disabled === true || entries.some(row => row && typeof row === 'object' && row.id === existing.id && row.disabled === true)
    return { changed: false, disabled, text }
  }
  if (entries.some(row => row && typeof row === 'object' && row.id === ID)) throw new Error(`The id ${ID} is already in use; no changes were made.`)
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const entry = `- insert:${newline}    - id: ${ID}${newline}      name: ${NAME}${newline}`
  let updated
  if (doc.contents?.flow) {
    if (rows.length !== 0) throw new Error('A non-empty flow-style profile patch cannot be updated safely; no changes were made.')
    const [start, end] = doc.contents.range
    updated = text.slice(0, start) + entry.trimEnd() + text.slice(end)
  } else {
    updated = text + (text && !text.endsWith('\n') ? newline : '') + entry
  }
  const check = parsePatch(updated).rows
  if (!check.some(row => Array.isArray(row?.insert) && row.insert.some(item => item?.id === ID && item?.name === NAME))) throw new Error('Could not validate the updated profile; no changes were made.')
  return { changed: true, disabled: false, text: updated }
}

export function registerKnowledge({ home, profile }) {
  if (!home || !/^[a-z0-9][a-z0-9._-]*$/i.test(profile) || profile === '.' || profile === '..') throw new Error('Choose a valid profile name.')
  const dir = join(home, 'profiles', profile)
  if (!existsSync(dir)) throw new Error(`Profile ${profile} does not exist in the selected data folder. Install DS Bot in that profile first.`)
  // The profile may use a custom Bot home, so absence of this lock is not proof that all hosts are stopped.
  if (existsSync(join(home, 'bot', 'state.lock'))) throw new Error('A team lock exists. Stop DS Bot/DSH and ensure the profile is not in use before retrying.')
  const file = join(dir, 'cordis.patch.yml')
  let stat, text = ''
  try {
    stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The profile patch is not a regular file; no changes were made.')
    if (stat.size > MAX_BYTES) throw new Error('The profile patch is too large; no changes were made.')
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const result = addKnowledgeEntry(text)
  if (!result.changed) return { ...result, text: undefined, file }
  const temp = join(dir, `.ds-bot-knowledge-${randomUUID()}.tmp`)
  let fd
  try {
    fd = openSync(temp, 'wx', stat ? stat.mode & 0o777 : 0o600)
    writeFileSync(fd, result.text, 'utf8')
    closeSync(fd); fd = undefined
    if (stat) {
      const current = lstatSync(file)
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino || readFileSync(file, 'utf8') !== text) throw new Error('The profile changed during setup; no changes were made. Retry with the host stopped.')
      renameSync(temp, file)
    } else {
      // Exclusive creation prevents overwriting a profile created during setup.
      linkSync(temp, file)
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temp) } catch {}
  }
  return { changed: true, disabled: false, file }
}
