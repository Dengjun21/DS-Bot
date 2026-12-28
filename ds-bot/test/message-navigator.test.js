import assert from 'node:assert/strict'
import { test } from 'node:test'
import { currentMessageIndex, messageEntriesOf, messageNavigatorPosition, virtualMessageWindow } from '../src/client/message-navigator.js'

function row({ session = 'active', role = 'prompt', turn = 1, id, text = 'A message', connected, bubbles } = {}) {
  const attrs = {
    'data-bt-message-session': session,
    'data-bt-message-role': role,
    'data-bt-message-turn': String(turn),
    'data-bt-message-id': id ?? null,
  }
  return {
    isConnected: connected,
    innerText: text,
    getAttribute: name => attrs[name] ?? null,
    querySelectorAll: selector => selector === '.bt-ububble, .bt-bubble' ? (bubbles ?? []) : [],
  }
}

test('the navigator keeps transcript order and includes messages from mounted earlier parts', () => {
  const earlierPrompt = row({ session: 'part-1', role: 'prompt', turn: 2, text: '  Earlier   question\nwith context ' })
  const earlierReply = row({ session: 'part-1', role: 'response', turn: 2, bubbles: [{ innerText: 'An earlier answer.' }] })
  const currentPrompt = row({ session: 'part-2', role: 'prompt', turn: 3, text: 'Current question' })
  const unrelated = row({ session: 'other-chat', text: 'Not part of this chat' })
  const event = row({ session: 'part-2', role: 'event', text: 'A system event' })
  const entries = messageEntriesOf({ querySelectorAll: () => [earlierPrompt, earlierReply, unrelated, event, currentPrompt] }, ['part-1', 'part-2'])

  assert.deepEqual(entries.map(entry => [entry.sessionId, entry.role, entry.text]), [
    ['part-1', 'prompt', 'Earlier question with context'],
    ['part-1', 'response', 'An earlier answer.'],
    ['part-2', 'prompt', 'Current question'],
  ])
  assert.equal(entries[0].row, earlierPrompt)
  assert.equal(entries[1].row, earlierReply)
})

test('message rows use message ids for stable keys and retain the full loaded transcript', () => {
  const stackedFirst = row({ session: 'room', role: 'response', turn: '', id: 'seq:10', text: 'First reply' })
  const stackedNext = row({ session: 'room', role: 'response', turn: '', id: 'seq:11', text: 'Second reply' })
  const entries = messageEntriesOf({ querySelectorAll: () => [stackedFirst, stackedNext] }, ['room'])
  assert.notEqual(entries[0].key, entries[1].key)
  assert.match(entries[0].key, /seq:10/)

  const rows = Array.from({ length: 105 }, (_, index) => row({ session: 'room', turn: index, text: `Message ${index}` }))
  const all = messageEntriesOf({ querySelectorAll: () => rows }, ['room'])
  assert.equal(all.length, 105)
  assert.equal(all[0].text, 'Message 0')
  assert.equal(all.at(-1).text, 'Message 104')
})

test('the current marker follows the message crossing the reading line', () => {
  const rects = [
    { top: -80, bottom: 8 },
    { top: 12, bottom: 40 },
    { top: 44, bottom: 78 },
    { top: 82, bottom: 120 },
  ]
  const entries = rects.map(rect => ({ row: { getBoundingClientRect: () => rect } }))
  const scroller = { getBoundingClientRect: () => ({ top: 10, height: 200 }) }

  assert.equal(currentMessageIndex(entries, scroller), 2)
  assert.equal(currentMessageIndex([], scroller), -1)
})

test('current-message lookup stays logarithmic for a large loaded transcript', () => {
  let measurements = 0
  const entries = Array.from({ length: 2048 }, (_, index) => ({
    row: {
      getBoundingClientRect: () => {
        measurements += 1
        return { top: index * 20, bottom: index * 20 + 20 }
      },
    },
  }))
  const scroller = { getBoundingClientRect: () => ({ top: 0, height: 600 }) }

  assert.equal(currentMessageIndex(entries, scroller), 6)
  assert.ok(measurements < 20, `expected binary search, measured ${measurements} rows`)
})

test('the navigator virtualizes long lists with a small overscanned window', () => {
  assert.deepEqual(virtualMessageWindow(1000, 3200, 320, 32, 3), {
    start: 97, end: 113, top: 3104, bottom: 28384,
  })
  assert.deepEqual(virtualMessageWindow(3, 100000, 120, 40, 2), {
    start: 0, end: 3, top: 0, bottom: 0,
  })
  assert.deepEqual(virtualMessageWindow(0, 0, 320, 32), {
    start: 0, end: 0, top: 0, bottom: 0,
  })
})

test('the popup stays within the viewport and flips above a trigger near the bottom edge', () => {
  const position = messageNavigatorPosition({ top: 290, bottom: 312, right: 390 }, 400, 320)
  assert.deepEqual(position, { top: 96, left: 70, width: 320 })

  const narrow = messageNavigatorPosition({ top: 8, bottom: 32, right: 310 }, 320, 800)
  assert.deepEqual(narrow, { top: 40, left: 10, width: 300 })
})
