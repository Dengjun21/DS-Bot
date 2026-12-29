import assert from 'node:assert/strict'
import { test } from 'node:test'
import { searchGroupBook } from '../src/host/group-search.js'
import { extractGroupSessionLines } from '../src/host/groups.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { roomItems } from '../src/host/mobile.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const line = (seq, text, extra = {}) => ({ seq, time: 1_000 + seq, text, ...extra })

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) {
    for (const child of tree) all(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}

async function loadGroupSearchComponent() {
  const code = await loadClientBundle("export { GroupSearch } from './src/client/group-search.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  return { harness, ...mod.exports }
}

test('every word must match a line, newest first, with its neighbours', () => {
  const records = [
    line(1, 'The rollout plan is ready', { botId: 'b1', who: 'Kai' }),
    line(2, 'nothing here'),
    line(3, 'Plan: rollout review tomorrow', { botId: 'b2', who: 'Mira' }),
    line(4, 'PLAN only'),
  ]
  const { results, hasMore } = searchGroupBook(records, 'plan rollout')
  assert.equal(hasMore, false)
  assert.deepEqual(results.map(hit => hit.seq), [3, 1])
  assert.equal(results[0].name, 'Mira')
  assert.equal(results[0].botId, 'b2')
  assert.equal(results[0].before?.text, 'nothing here')
  assert.equal(results[0].after?.text, 'PLAN only')
  assert.equal(results[1].before, undefined)
  assert.equal(results[1].after?.text, 'nothing here')
})

test('matching ignores case and skips records without text', () => {
  const records = [
    line(1, 'Release Checklist done', { botId: 'b1' }),
    { seq: 2, time: 2, kind: 'notice', reason: 'paused' },
    line(3, 'review release checklist'),
  ]
  const { results } = searchGroupBook(records, 'RELEASE checklist')
  assert.deepEqual(results.map(hit => hit.seq), [3, 1])
  assert.equal(results[0].after, undefined)
})

test('search hits carry the anchor used by their actual group-history row', () => {
  const [recoveredPost] = extractGroupSessionLines([{
    seq: 11,
    time: 1_011,
    type: 'user/message',
    data: {
      source: { kind: SOURCE_KIND, role: 'post', exchangeId: 'recovered-post-4', senderSessionId: 'b1', senderName: 'Writer' },
      content: [{ type: 'text', text: 'needle on a recovered Bot post' }],
    },
  }])
  const records = [
    line(1, 'needle on a user Session row', {
      session: true, eventSession: 'r1-part-1', eventSeq: 7, messageId: 'user-message-7',
    }),
    line(2, 'needle on an older recovered user row', {
      eventSession: 'r1-part-1', eventSeq: 8,
    }),
    line(3, 'needle on an outside Bot post', { session: true, botId: 'b1', exchangeId: 'post-3' }),
    line(4, recoveredPost.text, { ...recoveredPost, eventSession: 'r1-part-1' }),
    line(5, 'needle on a ledger Bot reply', { botId: 'b1', who: 'Writer' }),
    line(6, 'needle on a ledger user reply', { who: 'User' }),
    line(7, 'needle on a user message drained mid-round', {
      eventSession: 'r1-part-1', eventSeq: 9, messageId: 'user-message-9',
    }),
  ]
  const { results } = searchGroupBook(records, 'needle')
  assert.deepEqual(results.map(hit => [hit.seq, hit.messageId]), [
    [7, 'group-user:user-message-9'],
    [6, undefined],
    [5, undefined],
    [4, 'post:recovered-post-4'],
    [3, 'post:post-3'],
    [2, 'group-event:r1-part-1:8'],
    [1, 'group-user:user-message-7'],
  ])
})

test('group history gives direct user events and ledger user rows searchable anchors', () => {
  const events = [
    {
      seq: 7, time: 7, type: 'user/message',
      data: { id: 'user-message-7', source: { kind: 'user' }, content: [{ type: 'text', text: 'direct user post' }] },
    },
    { seq: 8, time: 8, type: 'tool/call', data: { callId: 'round-1', name: 'group_relay', arguments: '{}' } },
    {
      seq: 9, time: 9, type: 'tool/result',
      data: { message: { toolCallId: 'round-1', content: [{ type: 'text', text: '{"from":40,"to":42}' }] } },
    },
  ]
  const { items } = roomItems(events, range => {
    assert.deepEqual(range, { from: 40, to: 42 })
    return [{ kind: 'user', roomSeq: 42, text: 'ledger user post' }]
  }, undefined, undefined, 'r1-part-1')
  assert.deepEqual(items.map(item => [item.kind, item.messageId]), [
    ['user', 'group-user:user-message-7'],
    ['user', 'line:42'],
  ])
})

test('an empty query finds nothing and a longer book keeps the newest page', () => {
  assert.deepEqual(searchGroupBook([line(1, 'hello')], '   '), { results: [], hasMore: false })
  const records = Array.from({ length: 25 }, (_, index) => line(index + 1, `match number ${index + 1}`))
  const { results, hasMore } = searchGroupBook(records, 'match')
  assert.equal(hasMore, true)
  assert.equal(results.length, 20)
  assert.equal(results[0].seq, 25)
  assert.equal(results.at(-1).seq, 6)
})

test('exactly one page is not marked as having more', () => {
  const records = Array.from({ length: 20 }, (_, index) => line(index + 1, `match ${index + 1}`))
  const page = searchGroupBook(records, 'match')
  assert.equal(page.results.length, 20)
  assert.equal(page.hasMore, false)
  assert.equal(page.results[0].seq, 20)
  assert.equal(page.results.at(-1).seq, 1)
  assert.deepEqual(searchGroupBook(records, 'match', { offset: 20 }), { results: [], hasMore: false })
  assert.deepEqual(searchGroupBook(records, 'match', { before: 1 }), { results: [], hasMore: false })
})

test('one older hit past the page loads as a second page', () => {
  const records = Array.from({ length: 21 }, (_, index) => line(index + 1, `match ${index + 1}`))
  const first = searchGroupBook(records, 'match')
  assert.equal(first.results.length, 20)
  assert.equal(first.hasMore, true)
  assert.equal(first.results[0].seq, 21)
  assert.equal(first.results.at(-1).seq, 2)
  const older = searchGroupBook(records, 'match', { before: first.results.at(-1).seq })
  assert.equal(older.hasMore, false)
  assert.deepEqual(older.results.map(hit => hit.seq), [1])
  const byOffset = searchGroupBook(records, 'match', { offset: first.results.length })
  assert.equal(byOffset.hasMore, false)
  assert.deepEqual(byOffset.results.map(hit => hit.seq), [1])
})

test('a long line stays whole so the opened hit can show it', () => {
  const text = `${'x'.repeat(4_100)} needle`
  const beside = 'y'.repeat(4_500)
  const { results } = searchGroupBook([line(1, beside), line(2, text)], 'needle')
  assert.equal(results[0].text, text)
  assert.equal(results[0].before?.text, beside)
  assert.ok(results[0].text.endsWith('needle'))
})

test('selecting group-search results opens their messages in history and dismisses search', async () => {
  const { harness, GroupSearch } = await loadGroupSearchComponent()
  const originalFetch = globalThis.fetch
  const opened = []
  const closed = []
  const hits = [
    { seq: 42, botId: 'b1', name: 'Writer', text: 'Needle from a Bot', messageId: 'line:42' },
    { seq: 17, name: 'You', text: 'Needle from you', messageId: 'group-user:user-17' },
  ]
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body)
    assert.equal(request.endpoint, 'group-search')
    return { ok: true, json: async () => ({ ok: true, value: { results: hits, hasMore: false } }) }
  }
  try {
    const room = { id: 'r1', sessionId: 'r1-part-2', ownParts: ['r1-part-1'], name: 'Ops' }
    const actions = {
      openSession: (id, target) => opened.push({ id, target }),
      closeGroupSearch: token => closed.push(token),
    }
    const props = { room, roster: { byId: { b1: { name: 'Writer' } } }, token: 77, actions }
    const render = () => harness.render(harness.React.createElement(GroupSearch, props))
    let tree = render()
    all(tree, node => node.type === 'input')[0].props.onChange({ target: { value: 'needle' } })
    render()
    await new Promise(resolve => setTimeout(resolve, 250))
    await new Promise(resolve => setImmediate(resolve))
    tree = render()

    const rows = all(tree, node => node.props?.className === 'bt-gs-row')
    assert.equal(rows.length, 2)
    rows[0].props.onClick()
    rows[1].props.onClick()
    assert.deepEqual(opened, [
      {
        id: 'r1-part-2',
        target: {
          group: true,
          role: 'response',
          messageId: 'line:42',
          sessionIds: ['r1-part-2', 'r1', 'r1-part-1'],
        },
      },
      {
        id: 'r1-part-2',
        target: {
          group: true,
          role: 'prompt',
          messageId: 'group-user:user-17',
          sessionIds: ['r1-part-2', 'r1', 'r1-part-1'],
        },
      },
    ])
    assert.deepEqual(closed, [77, 77])
    assert.equal(all(tree, node => node.props?.className === 'bt-gs-detail').length, 0)
  } finally {
    harness.unmount()
    globalThis.fetch = originalFetch
  }
})

test('non-chat records (anchor, round, working, approval, notice, lookup, schedule) are excluded from hits and skipped for neighbors', () => {
  const records = [
    { event: 'anchor', id: 'a1', from: 1, text: 'needle in anchor' },
    line(1, 'Before conversation', { botId: 'b1', who: 'Kai' }),
    { seq: 2, time: 1_002, kind: 'working', botId: 'b1', who: 'Kai', text: 'needle working' },
    { seq: 3, time: 1_003, kind: 'lookup', botId: 'b1', who: 'Kai', text: 'needle lookup' },
    { seq: 4, time: 1_004, kind: 'notice', reason: 'failed', text: 'needle failure' },
    line(5, 'Actual needle match', { botId: 'b2', who: 'Mira' }),
    { seq: 6, time: 1_006, kind: 'approval', botId: 'b2', who: 'Mira', text: 'needle approval' },
    { event: 'round', from: 1, to: 6, passed: [], failed: [], text: 'needle round' },
    line(7, 'After conversation', { who: 'User' }),
    line(8, 'needle scheduled task', { schedule: true, eventSession: 'r1-part-1', eventSeq: 12 }),
  ]
  const { results, hasMore } = searchGroupBook(records, 'needle')
  assert.equal(hasMore, false)
  assert.deepEqual(results.map(hit => hit.seq), [5], 'only real chat messages should match')
  assert.equal(results[0].before?.seq, 1, 'before neighbor must skip working/lookup/notice rows')
  assert.equal(results[0].before?.text, 'Before conversation')
  assert.equal(results[0].after?.seq, 7, 'after neighbor must skip approval/round rows')
  assert.equal(results[0].after?.text, 'After conversation')
})
