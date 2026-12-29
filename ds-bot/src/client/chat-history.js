// Read the full, paginated Bot chat for export or a sequential Bot-to-Bot handoff.
// `chat` pages newest-first; formatting reverses them back into transcript order.
export const MAX_CHAT_HANDOFF_BYTES = 16 * 1024 * 1024

const NL = String.fromCharCode(10)

export async function collectChatPages(call, botId) {
  const pages = []
  const seen = new Set()
  let cursor
  for (let index = 0; index < 100_000; index += 1) {
    const page = await call('chat', { botId, ...(cursor === undefined ? {} : { cursor }), steps: true })
    if (!page || !Array.isArray(page.items)) throw new Error('Could not read the complete chat history')
    pages.push(page)
    const next = page.cursor ?? null
    if (next === null) return pages
    const key = JSON.stringify(next)
    if (seen.has(key)) throw new Error('Chat history paging repeated a page')
    seen.add(key)
    cursor = next
  }
  throw new Error('Chat history has too many pages to export safely')
}

const safeDate = value => {
  if (value === undefined || value === null || value === '') return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

const timeLabel = value => {
  const date = safeDate(value)
  return date === '' ? '' : ` · ${date}`
}

const textOf = value => (typeof value === 'string' ? value : '')
const nameOf = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
const jsonOf = value => {
  try { return JSON.stringify(value, null, 2) } catch { return '[Content could not be serialized]' }
}
const codeBlock = value => [ '', '', '```json', jsonOf(value), '```' ].join(NL)

function attachmentNotes(item) {
  const notes = []
  const files = [
    ...(Array.isArray(item.fileRefs) ? item.fileRefs : []),
    ...(Array.isArray(item.files) ? item.files : []),
    ...(Array.isArray(item.presented) ? item.presented : []),
    ...(item.file && typeof item.file === 'object' ? [item.file] : []),
  ]
  const seenFiles = new Set()
  for (const file of files) {
    const name = nameOf(file?.name ?? file?.filename ?? file?.path) || 'file'
    const key = `${name}:${typeof file?.bytes === 'number' ? file.bytes : file?.length ?? ''}`
    if (seenFiles.has(key)) continue
    seenFiles.add(key)
    notes.push(`[File attachment: ${name}]`)
  }
  const images = Array.isArray(item.imageRefs) ? item.imageRefs : []
  if (images.length > 0) {
    for (const image of images) notes.push(`[Image attachment${nameOf(image?.name) ? `: ${nameOf(image.name)}` : ''}]`)
  } else if (Number.isFinite(item.images) && item.images > 0) {
    notes.push(`[${item.images} image attachment${item.images === 1 ? '' : 's'}]`)
  }
  return notes
}

function messageBlock(label, item) {
  const heading = `### ${label}${timeLabel(item.time)}`
  const body = textOf(item.text).trimEnd()
  const extra = attachmentNotes(item)
  const bodyLines = body === '' ? ['[No text content]'] : [body]
  return [heading, '', ...bodyLines, ...(extra.length > 0 ? ['', ...extra] : [])].join(NL)
}

function itemBlock(item, botName) {
  switch (item?.kind) {
    case 'user':
      return messageBlock('You', item)
    case 'bot':
      return messageBlock(botName, item)
    case 'post':
      return messageBlock(nameOf(item.name) || 'Bot', item)
    case 'relay': {
      const reply = item.reply ?? {}
      const label = nameOf(reply.name) || nameOf(reply.botName) || 'Bot'
      const body = Array.isArray(reply.texts) ? reply.texts.join(`${NL}${NL}`) : textOf(reply.text ?? reply.body ?? reply.message)
      return messageBlock(label, { ...item, text: body })
    }
    case 'answer': {
      const body = textOf(item.text)
      const detail = Object.fromEntries(['questions', 'answers', 'handoff', 'views']
        .filter(key => item[key] !== undefined)
        .map(key => [key, item[key]]))
      return [`### Answer${timeLabel(item.time)}`, '', body || (Object.keys(detail).length === 0 ? '[Answer]' : codeBlock(detail))].join(NL)
    }
    case 'steps': {
      const tools = Array.isArray(item.tools) ? item.tools : []
      if (tools.length === 0) return ''
      const rows = tools.map(tool => {
        const label = nameOf(tool?.label) || nameOf(tool?.name) || 'Tool'
        const name = nameOf(tool?.name)
        const nameLabel = name && name !== label ? ` (${name})` : ''
        const status = tool?.ok === true ? ' — completed' : tool?.ok === false ? ' — failed' : ''
        return `- ${label}${nameLabel}${status}`
      })
      return [`#### Tool activity${timeLabel(item.time)}`, '', ...rows].join(NL)
    }
    case 'divider':
      return `## Earlier chat part${timeLabel(item.time)}`
    case 'compaction':
      return `> [Checkpoint${Number.isInteger(item.shadowedItemCount) ? ` · ${item.shadowedItemCount} earlier items` : ''}]${item.summary ? ` ${item.summary}` : ''}${timeLabel(item.time)}`
    case 'view':
      return [`### ${nameOf(item.title) || 'View'}${timeLabel(item.time)}`, ...(item.view === undefined ? [] : [codeBlock(item.view)])].join(NL)
    case 'closed': {
      const detail = item.question ?? item.closed ?? item.title ?? item.view
      return [`### Answered interaction${timeLabel(item.time)}`, ...(detail === undefined ? [] : [codeBlock(detail)])].join(NL)
    }
    case 'event': {
      const who = nameOf(item.name) || 'Chat'
      const role = nameOf(item.role) || 'event'
      const text = textOf(item.text)
      return `> [${who} · ${role}]${text ? ` ${text}` : ''}${timeLabel(item.time)}`
    }
    default: {
      const text = textOf(item?.text ?? item?.title)
      if (text !== '') return [`### ${nameOf(item?.kind) || 'Chat item'}${timeLabel(item?.time)}`, '', text].join(NL)
      return item?.kind ? `> [${nameOf(item.kind)}]${timeLabel(item.time)}` : ''
    }
  }
}

export function chatHistoryMarkdown(botName, pages, { exportedAt = Date.now() } = {}) {
  const name = nameOf(botName) || 'Bot'
  const exported = safeDate(exportedAt)
  const lines = [
    `# Chat history — ${name}`,
    '',
    `Exported: ${exported || 'unknown'}`,
    '',
    'This is the complete saved, user-visible conversation across the Bot’s chat parts. Tool activity is included where available. Attachment contents are not embedded; their names are listed in the relevant message.',
    '',
    '---',
    '',
  ]
  const orderedPages = Array.isArray(pages) ? [...pages].reverse() : []
  const blocks = orderedPages.flatMap(page => Array.isArray(page?.items) ? page.items : [])
    .map(item => itemBlock(item, name))
    .filter(Boolean)
  lines.push(blocks.length > 0 ? blocks.join(`${NL}${NL}---${NL}${NL}`) : '_No saved chat messages._')
  return `${lines.join(NL).trimEnd()}${NL}`
}

export function chatHistoryFilename(botName) {
  const name = String(botName ?? 'Bot').normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64)
  return `${name || 'bot'}-chat-history.md`
}

export function base64Of(bytes) {
  let text = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(text)
}

export function handoffPrompt(botName) {
  return `Sequential handoff from ${nameOf(botName) || 'another Bot'}. The previous Bot has finished. Read the attached full chat transcript, follow the latest user instructions and decisions, and continue the work. If the next step is unclear, ask the user.`
}
