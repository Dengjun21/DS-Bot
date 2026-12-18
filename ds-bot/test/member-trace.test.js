import test from 'node:test'
import assert from 'node:assert/strict'
import { callTargetOf, install, traceOfEvents } from '../src/host/member-trace.js'

// A log of one member's turn, in the shape DSH keeps it: tool calls name their own
// arguments, and a result answers by callId.
const call = (callId, name, args, time, seq) => ({ type: 'tool/call', time, seq, data: { callId, name, arguments: JSON.stringify(args) } })
const result = (callId, time, extra = {}) => ({ type: 'tool/result', time, data: { callId, message: { content: [] }, ...extra } })
const said = (text, time) => ({ type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } } })
const start = time => ({ type: 'turn/start', time, data: {} })
const end = time => ({ type: 'turn/end', time, data: {} })

function memberTraceHarness(events) {
  const listeners = new Map()
  const room = { id: 'room', name: 'Build', members: ['writer'], sessions: { writer: 'writer-session' } }
  const agents = new Map([['writer-session', { session: { snapshotEvents: () => events } }]])
  const rt = {
    ctx: {
      get: name => name === 'agents' ? agents : undefined,
      on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]); return () => {} },
    },
    groupOwners: new Map([['writer-session', { botId: 'writer', roomId: 'room' }]]),
    live: new Map([['writer-session', { turn: 3 }]]),
    roomOf: id => id === 'room' ? room : undefined,
    botOf: id => id === 'writer' ? { name: 'Writer' } : undefined,
  }
  install(rt)
  const emitStream = frame => listeners.get('agent/assistant-stream').at(-1)({ agent: { id: 'writer-session' }, frame })
  return { rt, emitStream, listeners }
}

test('a call shows the file it works on, and its result closes it', () => {
  const trace = traceOfEvents([
    start(1000),
    call('c1', 'read', { file_path: '/work/app/src/board.ts' }, 1100, 1),
    result('c1', 1600),
  ], { working: false })
  assert.equal(trace.since, 1000)
  assert.deepEqual(trace.steps.map(step => [step.kind, step.name, step.target, step.status, step.ms]), [
    ['tool', 'read', 'board.ts', 'done', 500],
  ])
})

test('a call still in flight reads as running while the turn runs', () => {
  const trace = traceOfEvents([
    start(1000),
    call('c1', 'bash', { command: 'npm test' }, 1100, 1),
  ], { working: true })
  assert.equal(trace.steps.at(-1).status, 'running')
})

// A restart ends the turn's event stream without a `turn/end`: the call never answered,
// so it is not still running.
test('a call left open by a turn that is no longer running reads as interrupted', () => {
  const trace = traceOfEvents([start(1000), call('c1', 'bash', {}, 1100, 1)], { working: false })
  assert.equal(trace.steps.at(-1).status, 'interrupted')
})

test('a failed result is a failure, however the host reports it', () => {
  for (const extra of [{ message: { content: [], isError: true } }, { isError: true }, { ok: false }, { error: 'boom' }]) {
    const trace = traceOfEvents([start(1), call('c1', 'write', {}, 2, 1), result('c1', 3, extra)], { working: false })
    assert.equal(trace.steps.at(-1).status, 'failed', JSON.stringify(extra))
  }
})

test('an earlier turn is left out: the trace answers what the member is doing now', () => {
  const trace = traceOfEvents([
    start(100),
    call('old', 'read', { path: '/w/old.ts' }, 110, 1),
    result('old', 120),
    end(130),
    start(900),
    call('new', 'edit', { path: '/w/new.ts' }, 910, 2),
    result('new', 990),
  ], { working: true })
  assert.equal(trace.since, 900)
  assert.deepEqual(trace.steps.map(step => step.target), ['new.ts'])
})

test('a message narrates its step, and a targetless call still names its kind', () => {
  const trace = traceOfEvents([
    start(1),
    said('Let me check the tests first.', 2),
    call('c1', 'glob', {}, 3, 1),
  ], { working: true })
  assert.deepEqual(trace.steps.map(step => step.kind), ['note', 'tool'])
  assert.equal(trace.steps[0].text, 'Let me check the tests first.')
  assert.equal(trace.steps[1].name, 'glob')
  assert.equal(trace.steps[1].target, undefined)
})

test('reasoning shows as its own step, and never as raw markup in the narration', () => {
  const trace = traceOfEvents([
    start(1),
    said('<think>Check the tests first, then the config.</think>The config is the likely cause.', 2),
  ], { working: true })
  assert.deepEqual(trace.steps.map(step => step.kind), ['thought', 'note'])
  assert.equal(trace.steps[0].text, 'Check the tests first, then the config.')
  assert.equal(trace.steps[1].text, 'The config is the likely cause.')
  assert.equal(trace.current, 'The config is the likely cause.')
})

test('a message that only reasons says nothing it did not say', () => {
  const trace = traceOfEvents([start(1), said('<think>Weighing two ways.</think>', 2)], { working: true })
  assert.deepEqual(trace.steps.map(step => step.kind), ['thought'])
  assert.equal(trace.current, undefined)
})

test('native reasoning blocks in a saved assistant message show as thought steps', () => {
  const trace = traceOfEvents([
    start(1),
    {
      type: 'assistant/message', time: 2,
      data: { step: 1, message: { content: [
        { type: 'reasoning', text: 'Check the tests before changing code.' },
        { type: 'text', text: 'I will start with the tests.' },
      ] } },
    },
  ], { working: true })
  assert.deepEqual(trace.steps.map(({ kind, text }) => [kind, text]), [
    ['thought', 'Check the tests before changing code.'],
    ['note', 'I will start with the tests.'],
  ])
})

test('reasoning signatures are hidden from both saved and live thoughts', () => {
  const saved = traceOfEvents([start(1), {
    type: 'assistant/message', time: 2,
    data: { message: { content: [{ type: 'reasoning', text: '<signature>private</signature>\nCheck the tests.' }] } },
  }], { working: true })
  assert.equal(saved.steps[0].text, 'Check the tests.')

  const { rt, emitStream } = memberTraceHarness([start(1)])
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 1 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: '<signature>private' } })
  assert.deepEqual(rt.memberTrace('room', 'writer').steps, [])
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: '</signature>\nCheck the tests.' } })
  assert.equal(rt.memberTrace('room', 'writer').steps[0].text, 'Check the tests.')
})

test('a live reasoning delta appears before the tool action and updates in place', () => {
  const events = [start(1)]
  const { rt, emitStream } = memberTraceHarness(events)
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 2 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'Check the failing tests first' } })
  let trace = rt.memberTrace('room', 'writer')
  assert.equal(trace.working, true)
  assert.deepEqual(trace.steps.map(({ kind, text, status }) => [kind, text, status]), [
    ['thought', 'Check the failing tests first', 'running'],
  ])
  const thoughtId = trace.steps[0].id

  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: ', then inspect the config.' } })
  events.push(call('c1', 'read', { path: '/work/package.json' }, Date.now() + 100, 1))
  trace = rt.memberTrace('room', 'writer')
  assert.deepEqual(trace.steps.map(({ kind, text }) => [kind, text]), [
    ['thought', 'Check the failing tests first, then inspect the config.'],
    ['tool', undefined],
  ])
  assert.equal(trace.steps[0].id, thoughtId)
})

test('completed stream thoughts remain in the chain as the next model step starts', () => {
  const { rt, emitStream } = memberTraceHarness([start(1)])
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 1 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'First inspect the tests.' } })
  emitStream({ type: 'end', attemptId: 'try-1', turn: 3 })
  emitStream({ type: 'start', attemptId: 'try-2', turn: 3, step: 2 })
  emitStream({ type: 'chunk', attemptId: 'try-2', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'Now check the config.' } })
  const trace = rt.memberTrace('room', 'writer')
  assert.deepEqual(trace.steps.map(({ text, status }) => [text, status]), [
    ['First inspect the tests.', undefined],
    ['Now check the config.', 'running'],
  ])
})

test('streamed thoughts are cleared when the member turn ends', () => {
  const events = [start(1)]
  const { rt, emitStream, listeners } = memberTraceHarness(events)
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 1 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'Check the tests.' } })
  assert.equal(rt.memberTrace('room', 'writer').steps.length, 1)
  const finished = end(Date.now())
  events.push(finished)
  listeners.get('session/event').at(-1)({ id: 'writer-session' }, finished)
  rt.live.delete('writer-session')
  const trace = rt.memberTrace('room', 'writer')
  assert.equal(trace.working, false)
  assert.deepEqual(trace.steps, [])
})

test('a streamed inline think span is visible before its closing tag arrives', () => {
  const { rt, emitStream } = memberTraceHarness([start(1)])
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 1 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'text-delta', index: 0, text: '<think>Run the tests before opening' } })
  const trace = rt.memberTrace('room', 'writer')
  assert.deepEqual(trace.steps.map(({ kind, text }) => [kind, text]), [
    ['thought', 'Run the tests before opening'],
  ])
})

test('a plain streamed pre-tool narration is visible as a live note', () => {
  const { rt, emitStream } = memberTraceHarness([start(1)])
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 1 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'text-delta', index: 0, text: 'I will inspect the tests first.' } })
  const trace = rt.memberTrace('room', 'writer')
  assert.deepEqual(trace.steps.map(({ kind, text, status }) => [kind, text, status]), [
    ['note', 'I will inspect the tests first.', 'running'],
  ])
})

test('the streamed thought is not repeated when the Session snapshot commits it', () => {
  const events = [start(1)]
  const { rt, emitStream } = memberTraceHarness(events)
  emitStream({ type: 'start', attemptId: 'try-1', turn: 3, step: 2 })
  emitStream({ type: 'chunk', attemptId: 'try-1', turn: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'Check the tests first.' } })
  events.push({
    type: 'assistant/message', time: Date.now() + 100,
    data: { step: 2, message: { content: [{ type: 'reasoning', text: 'Check the tests first.' }] } },
  })
  const trace = rt.memberTrace('room', 'writer')
  assert.deepEqual(trace.steps.map(({ kind, text }) => [kind, text]), [
    ['thought', 'Check the tests first.'],
  ])
})

test('a shell call names the command it runs', () => {
  const trace = traceOfEvents([
    start(1),
    call('c1', 'bash', { command: 'npm test -- embed', description: 'Re-run the embed tests' }, 2, 1),
  ], { working: true })
  assert.equal(trace.steps.at(-1).target, 'npm test -- embed')
  assert.equal(trace.steps.at(-1).note, 'Re-run the embed tests')
})

test('a search shows the query and a fetch shows the site', () => {
  const query = traceOfEvents([start(1), call('c1', 'web_search', { query: 'release notes' }, 2, 1)], { working: true })
  assert.equal(query.steps.at(-1).target, 'release notes')
  const site = traceOfEvents([start(1), call('c1', 'fetch', { url: 'https://example.com/a/b' }, 2, 1)], { working: true })
  assert.equal(site.steps.at(-1).target, 'example.com')
})

test('the description a call carries survives, since it says it best', () => {
  const trace = traceOfEvents([
    start(1),
    call('c1', 'bash', { command: 'ls', description: 'List the working folder' }, 2, 1),
  ], { working: true })
  assert.equal(trace.steps.at(-1).note, 'List the working folder')
})

test('a long turn is cut from the front and says so', () => {
  const events = [start(1)]
  for (let i = 0; i < 12; i += 1) events.push(call(`c${i}`, 'read', { path: `/w/${i}.ts` }, 2 + i, i))
  const trace = traceOfEvents(events, { working: true, max: 5 })
  assert.equal(trace.steps.length, 5)
  assert.equal(trace.cut, true)
  assert.deepEqual(trace.steps.map(step => step.target), ['7.ts', '8.ts', '9.ts', '10.ts', '11.ts'])
})

test('nothing to read is an empty trace, not an error', () => {
  // A member that never worked has no log at all, and an empty one answers the same way.
  assert.deepEqual(traceOfEvents(undefined), { steps: [] })
  assert.deepEqual(traceOfEvents([], { working: true }), { steps: [] })
  assert.deepEqual(traceOfEvents('not a log'), { steps: [] })
})

test('a call without a name, or arguments that are not JSON, is skipped or left bare', () => {
  const bare = traceOfEvents([start(1), { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: 'not json' } }], { working: true })
  assert.equal(bare.steps.at(-1).target, undefined)
  const unnamed = traceOfEvents([start(1), { type: 'tool/call', data: { callId: 'c1', name: '  ' } }], { working: true })
  assert.equal(unnamed.steps.length, 0)
})

test('the target is the same one the capsule over the composer shows', () => {
  assert.equal(callTargetOf({ file_path: 'C:\\work\\app\\main.ts' }), 'main.ts')
  assert.equal(callTargetOf({ pattern: 'TODO' }), 'TODO')
  assert.equal(callTargetOf({}), undefined)
  assert.equal(callTargetOf({ url: 'not a url' }), undefined)
})
