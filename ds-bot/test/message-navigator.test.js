import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeMessageScroller, currentMessageIndex, installMessageNavigator, messageEntriesOf, messageNavigatorPosition, virtualMessageWindow } from '../src/client/message-navigator.js'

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

test('the navigator shows only user prompts, including those in mounted earlier parts', () => {
  const earlierPrompt = row({ session: 'part-1', role: 'prompt', turn: 2, text: '  Earlier   question\nwith context ' })
  const earlierReply = row({ session: 'part-1', role: 'response', turn: 2, bubbles: [{ innerText: 'An earlier answer.' }] })
  const currentPrompt = row({ session: 'part-2', role: 'prompt', turn: 3, text: 'Current question' })
  const unrelated = row({ session: 'other-chat', text: 'Not part of this chat' })
  const event = row({ session: 'part-2', role: 'event', text: 'A system event' })
  const entries = messageEntriesOf({ querySelectorAll: () => [earlierPrompt, earlierReply, unrelated, event, currentPrompt] }, ['part-1', 'part-2'])

  assert.deepEqual(entries.map(entry => [entry.sessionId, entry.role, entry.text]), [
    ['part-1', 'prompt', 'Earlier question with context'],
    ['part-2', 'prompt', 'Current question'],
  ])
  assert.equal(entries[0].row, earlierPrompt)
  assert.equal(entries[1].row, currentPrompt)
  assert.equal(entries.some(entry => entry.row === earlierReply), false, 'Bot responses are not listed')
})

test('message rows use message ids for stable keys and retain the full loaded transcript', () => {
  const stackedFirst = row({ session: 'room', role: 'prompt', turn: '', id: 'seq:10', text: 'First prompt' })
  const stackedNext = row({ session: 'room', role: 'prompt', turn: '', id: 'seq:11', text: 'Second prompt' })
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

test('the right-side rail stays in the viewport and centers short lists on the transcript', () => {
  const full = messageNavigatorPosition({ top: 290, bottom: 312, right: 390 }, 400, 320)
  assert.deepEqual(full, { top: 124, right: 18, width: 320 })

  const narrow = messageNavigatorPosition({ top: 8, bottom: 32, right: 310 }, 320, 800)
  assert.deepEqual(narrow, { top: 10, right: 10, width: 300 })

  const short = messageNavigatorPosition({ top: 0, bottom: 600, right: 1024 }, 1024, 768, 3)
  assert.deepEqual(short, { top: 241, right: 10, width: 320 })

  const withSearch = messageNavigatorPosition({ top: 0, bottom: 600, right: 1024 }, 1024, 768, 3, 36, true)
  assert.deepEqual(withSearch, { top: 223, right: 10, width: 320 }, 'the fixed search slot is included in panel placement')
})

test('the active message scroller is chosen from the largest visible conversation center', () => {
  const createNode = ({ center = false, scroller = false, area = 1, children = [], messages = false, hidden = false } = {}) => ({
    ownerDocument: { defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) } },
    getBoundingClientRect: () => ({ width: area, height: 1 }),
    matches: selector => (selector === '[data-bt-center]' && center)
      || (selector === '[data-bt-scroll]' && scroller)
      || (selector === '[data-bt-message-session]' && messages),
    querySelectorAll: selector => selector === '[data-bt-center]' || selector === '[data-bt-scroll]' ? children : [],
    querySelector: selector => selector === '[data-bt-message-session]' && messages ? {} : null,
    closest: () => hidden ? {} : null,
  })
  const smallScroll = createNode({ scroller: true, area: 200, messages: true })
  const smallCenter = createNode({ center: true, area: 200, children: [smallScroll] })
  const activeScroll = createNode({ scroller: true, area: 900, messages: true })
  const activeCenter = createNode({ center: true, area: 900, children: [activeScroll] })
  const hiddenCenter = createNode({ center: true, area: 1200, hidden: true, children: [createNode({ scroller: true, area: 1200, messages: true })] })
  const root = { querySelectorAll: selector => selector === '[data-bt-center]' ? [smallCenter, activeCenter, hiddenCenter] : [] }

  assert.equal(activeMessageScroller(root), activeScroll)

  const emptyScroll = createNode({ scroller: true, area: 900 })
  const emptyCenter = createNode({ center: true, area: 900, children: [emptyScroll] })
  const emptyRoot = { querySelectorAll: selector => selector === '[data-bt-center]' ? [emptyCenter] : [] }
  assert.equal(activeMessageScroller(emptyRoot), emptyScroll, 'the visible chat scroller is retained for an empty group')
})

test('the single navigator is registered as an additive shell overlay', () => {
  const calls = []
  let removed = false
  const slots = {
    inject(name, install) { calls.push(['inject', name]); return install() },
    register(options, component) {
      calls.push(['register', options, component])
      return () => { removed = true }
    },
  }
  const inject = () => ({ actions: {} })
  const dispose = installMessageNavigator(slots, inject)
  assert.equal(calls[0][0], 'inject')
  assert.equal(calls[0][1], 'shell.overlay')
  assert.deepEqual(calls[1][1], { name: 'shell.overlay', id: 'message-navigator', order: 45, inject })
  assert.equal(calls[1][2].name, 'MessageNavigator')
  dispose()
  assert.equal(removed, true)
})
