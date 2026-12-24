import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  base64Of,
  chatHistoryFilename,
  chatHistoryMarkdown,
  collectChatPages,
  MAX_CHAT_HANDOFF_BYTES,
} from '../src/client/chat-history.js'

const olderPage = {
  items: [
    { kind: 'divider', time: 1_700_000_000_000 },
    { kind: 'user', text: 'Please inspect this.', time: 1_700_000_001_000, fileRefs: [{ name: 'spec.pdf' }], imageRefs: [{ name: 'sketch.png' }] },
  ],
  cursor: null,
}
const newerPage = {
  items: [
    { kind: 'bot', text: 'I checked the request.', time: 1_700_000_002_000 },
    { kind: 'steps', time: 1_700_000_003_000, tools: [{ name: 'read_file', label: 'Opening a file', ok: true }] },
  ],
  cursor: { part: 1, beforeSeq: 22 },
}

test('the full Markdown export puts older parts and pages before the latest chat', () => {
  const markdown = chatHistoryMarkdown('Writer', [newerPage, olderPage], { exportedAt: 0 })
  assert.match(markdown, /^# Chat history — Writer/)
  assert.match(markdown, /Exported: 1970-01-01T00:00:00\.000Z/)
  assert.ok(markdown.indexOf('## Earlier chat part') < markdown.indexOf('### You'))
  assert.ok(markdown.indexOf('### You') < markdown.indexOf('### Writer'))
  assert.ok(markdown.indexOf('### Writer') < markdown.indexOf('#### Tool activity'))
  assert.match(markdown, /Please inspect this\./)
  assert.match(markdown, /\[File attachment: spec\.pdf\]/)
  assert.match(markdown, /\[Image attachment: sketch\.png\]/)
  assert.match(markdown, /Opening a file \(read_file\) — completed/)
  assert.match(markdown, /Attachment contents are not embedded/)
})

test('chat export reads every page, keeps tool summaries, and stops at the first empty cursor', async () => {
  const sent = []
  const pages = [newerPage, olderPage]
  const call = async (endpoint, body) => {
    sent.push([endpoint, body])
    return pages[sent.length - 1]
  }
  const result = await collectChatPages(call, 'writer')
  assert.deepEqual(result, pages)
  assert.deepEqual(sent, [
    ['chat', { botId: 'writer', steps: true }],
    ['chat', { botId: 'writer', cursor: { part: 1, beforeSeq: 22 }, steps: true }],
  ])
})

test('chat export refuses a repeated cursor instead of looping forever', async () => {
  let reads = 0
  await assert.rejects(collectChatPages(async () => {
    reads += 1
    return { items: [], cursor: { part: 0, beforeSeq: 10 } }
  }, 'writer'), /repeated a page/)
  assert.equal(reads, 2)
})

test('handoff filenames are safe and transcript bytes are base64-encoded as UTF-8', () => {
  assert.equal(chatHistoryFilename('A/B: Writer'), 'A-B--Writer-chat-history.md')
  assert.equal(base64Of(new TextEncoder().encode('café')), Buffer.from('café').toString('base64'))
  assert.equal(MAX_CHAT_HANDOFF_BYTES, 16 * 1024 * 1024)
})
