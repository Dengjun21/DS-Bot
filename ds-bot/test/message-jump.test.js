import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findMessageRow, groupHistoryCursorKey, highlightMessage, messageAnchor, messageJumpStep, messageJumpTarget } from '../src/client/message-jump.js'
import { stackReplies } from '../src/shared/group-replies.js'
import { dispatchMessageJump, MESSAGE_JUMP_EVENT } from '../src/shared/message-jump-event.js'

test('a selected message can jump to its start while preserving the normal centered jump', () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  let clearHighlight
  const added = []
  const removed = []
  let scrollOptions
  const row = {
    scrollIntoView: options => { scrollOptions = options },
    classList: { add: value => added.push(value), remove: value => removed.push(value) },
  }
  globalThis.setTimeout = callback => { clearHighlight = callback; return 1 }
  globalThis.clearTimeout = () => {}
  try {
    highlightMessage(row, undefined, { block: 'start' })
    assert.deepEqual(scrollOptions, { block: 'start', behavior: 'instant' })
    assert.deepEqual(added, ['bt-message-jump'])
    clearHighlight()
    assert.deepEqual(removed, ['bt-message-jump'])

    highlightMessage(row)
    assert.deepEqual(scrollOptions, { block: 'center', behavior: 'instant' })
    clearHighlight()
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
})

test('a group jump pages through older-part cursors that have no beforeSeq', () => {
  const tried = new Set()
  for (const raw of [{ part: 2 }, { part: 1, beforeSeq: 61 }]) {
    const cursor = groupHistoryCursorKey(raw)
    assert.notEqual(cursor, null)
    assert.equal(messageJumpStep({ row: undefined, waiting: false, failed: false, cursor }, tried), 'load')
    tried.add(cursor)
  }
  assert.equal(messageJumpStep({ row: {}, waiting: false, failed: false, cursor: null }, tried), 'found')
})

test('plugin message-jump requests are claimable by the desktop transcript pager', () => {
  let dispatched
  class FakeCustomEvent {
    constructor(type, options) {
      this.type = type
      this.detail = options.detail
      this.cancelable = options.cancelable
      this.defaultPrevented = false
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true }
  }
  const browserWindow = {
    CustomEvent: FakeCustomEvent,
    dispatchEvent(event) { dispatched = event; event.preventDefault() },
  }
  const target = { group: true, role: 'prompt', messageId: 'group-user:7' }
  assert.equal(dispatchMessageJump('room-part-2', target, browserWindow), true)
  assert.equal(dispatched.type, MESSAGE_JUMP_EVENT)
  assert.deepEqual(dispatched.detail, { sessionId: 'room-part-2', target })
})

test('a palette response hit prefers the reply when its prompt has the same text', () => {
  const snippet = 'Repeat this phrase'
  const row = role => ({
    textContent: snippet,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = row('prompt')
  const reply = row('response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet, role: 'response' })
  assert.equal(findMessageRow(root, target), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
  assert.equal(findMessageRow(root, { ...target, role: 'prompt' }), prompt)
  assert.equal(findMessageRow({ querySelectorAll: () => [prompt] }, target, false), undefined)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }), reply)
  assert.equal(findMessageRow(root, { ...target, role: undefined, snippet: 'not rendered' }), prompt)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }, false), undefined)
})

test('a response hit matches text across adjacent DOM paragraphs', () => {
  const text = (value, role) => ({
    textContent: value,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = text('What happened?', 'prompt')
  const reply = text('It happened here.还有更多。', 'response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet: '…here. 还有', role: 'response' })
  assert.equal(findMessageRow(root, target, false), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
})

test('a synthetic DM hit finds a unique response even when its guessed turn differs', () => {
  const reply = (sessionId, turn) => ({
    textContent: 'Background work is done.',
    getAttribute: name => ({
      'data-bt-message-session': sessionId, 'data-bt-message-turn': String(turn), 'data-bt-message-role': 'response',
    })[name],
  })
  const match = reply('dm', 2)
  const rows = [reply('other', 7), match]
  const root = { querySelectorAll: selector => selector === '[data-bt-message-session]' ? rows : rows.filter(row => selector === `[data-bt-message-turn="${row.getAttribute('data-bt-message-turn')}"]`) }
  const target = messageJumpTarget('dm', { turn: 7, snippet: 'Background work is done.', role: 'response', synthetic: true })
  assert.equal(findMessageRow(root, target), match)
  rows.pop()
  assert.equal(findMessageRow(root, target), undefined)
  rows.push(match, reply('dm', 3))
  assert.equal(findMessageRow(root, target), undefined)
  assert.equal(messageJumpTarget('group', { ...target, group: true }), null)
})

test('a group result jump matches by messageId alone, including stacked roomSeqs', () => {
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  assert.deepEqual(target, {
    sessionId: 'room-1',
    snippet: undefined,
    synthetic: false,
    role: 'response',
    group: true,
    messageId: 'line:12',
  })
  const attrs = messageAnchor('room-1', undefined, 'response', 'line:11', ['line:11', 'line:12'])
  assert.equal(attrs['data-bt-message-id'], 'line:11')
  assert.equal(attrs['data-bt-message-ids'], 'line:11 line:12')
  const row = { getAttribute: name => attrs[name] }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [row] : []) }
  assert.equal(findMessageRow(root, target), row)
  assert.equal(findMessageRow(root, { ...target, messageId: 'line:11' }), row)
  assert.equal(findMessageRow(root, { ...target, messageId: 'line:13' }), undefined)
})

test('a group result jump matches across earlier room parts via sessionIds', () => {
  const target = messageJumpTarget('room-part-2', {
    group: true,
    role: 'response',
    messageId: 'line:12',
    sessionIds: ['room-part-2', 'room-1', 'room-part-1'],
  })
  const earlierAttrs = messageAnchor('room-part-1', undefined, 'response', 'line:12')
  const unrelatedAttrs = messageAnchor('other-room', undefined, 'response', 'line:12')
  const earlierRow = { getAttribute: name => earlierAttrs[name] }
  const unrelatedRow = { getAttribute: name => unrelatedAttrs[name] }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [unrelatedRow, earlierRow] : []) }
  assert.equal(findMessageRow(root, target), earlierRow)
  assert.equal(findMessageRow(root, messageJumpTarget('room-part-2', { group: true, role: 'response', messageId: 'line:12' })), undefined)
})

test('stackReplies collects all roomSeqs across stacked posts from the same Bot', () => {
  const stacked = stackReplies([
    { botId: 'b', text: 'First update', roomSeq: 11, time: 100 },
    { botId: 'b', text: 'Final result', roomSeq: 12, time: 200 },
    { botId: 'c', text: 'Another bot', roomSeq: 13, time: 300 },
  ])
  assert.equal(stacked.length, 2)
  assert.deepEqual(stacked[0].roomSeqs, [11, 12])
  assert.deepEqual(stacked[1].roomSeqs, [13])
})
