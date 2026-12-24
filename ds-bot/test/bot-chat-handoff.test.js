import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSource } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-actions.js'
import { MAX_CHAT_HANDOFF_BYTES } from '../src/client/chat-history.js'

const botA = { id: 'a', name: 'First Bot', sessionId: 'a-current', parts: ['a-old', 'a-current'] }
const botB = { id: 'b', name: 'Second Bot', sessionId: 'b-current', parts: ['b-current'] }
const room = { id: 'room', name: 'A group', members: ['a', 'b'] }

function harness(historyPages) {
  const roster = createSource({ bots: [botA, botB], byId: { a: botA, b: botB }, roomsById: { room }, readOnly: false })
  const ui = createSource({})
  const calls = []
  const pages = historyPages ?? [
    { items: [{ kind: 'bot', text: 'First Bot finished.' }], cursor: { part: 0, beforeSeq: 9 } },
    { items: [{ kind: 'user', text: 'Please write the report.' }], cursor: null },
  ]
  const call = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'chat') return pages[body.cursor === undefined ? 0 : 1]
    if (endpoint === 'stage-file') return { id: 'staged-history' }
    if (endpoint === 'send') return true
    throw new Error(`Unexpected endpoint ${endpoint}`)
  }
  const actions = teamActions({
    call,
    after: promise => promise,
    partFor: id => roster.getSnapshot().bots.find(bot => bot.id === id)?.sessionId ?? id,
    roster,
    ui,
  })
  return { actions, calls }
}

test('handoff sends the entire transcript file to one other Bot private chat, not a group', async () => {
  const { actions, calls } = harness()
  const targetName = await actions.handoffChat('a', 'b')
  assert.equal(targetName, 'Second Bot')
  assert.deepEqual(calls.map(([endpoint]) => endpoint), ['chat', 'chat', 'stage-file', 'send'])
  assert.deepEqual(calls.at(-1), ['send', {
    sessionId: 'b-current',
    text: 'Sequential handoff from First Bot. The previous Bot has finished. Read the attached full chat transcript, follow the latest user instructions and decisions, and continue the work. If the next step is unclear, ask the user.',
    files: ['staged-history'],
  }])
  const staged = calls.find(([endpoint]) => endpoint === 'stage-file')[1]
  assert.equal(staged.name, 'First-Bot-chat-history.md')
  const transcript = Buffer.from(staged.data, 'base64').toString('utf8')
  assert.ok(transcript.indexOf('Please write the report.') < transcript.indexOf('First Bot finished.'))
  assert.match(transcript, /# Chat history — First Bot/)
})

test('handoff accepts only a different Bot from the team, never a room or itself', async () => {
  const { actions, calls } = harness()
  await assert.rejects(actions.handoffChat('a', 'a'), /Choose another Bot/)
  await assert.rejects(actions.handoffChat('a', 'room'), /Choose another Bot/)
  assert.deepEqual(calls, [])
})

test('handoff enforces the 16 MiB limit before staging or sending', async () => {
  const pages = [{ items: [{ kind: 'bot', text: 'x'.repeat(MAX_CHAT_HANDOFF_BYTES) }], cursor: null }]
  const { actions, calls } = harness(pages)
  await assert.rejects(actions.handoffChat('a', 'b'), /16 MB max/)
  assert.deepEqual(calls.map(([endpoint]) => endpoint), ['chat'])
})

test('handoff refuses a read-only team before reading or sending any transcript', async () => {
  const { calls } = harness()
  // Exercise a fresh store so the live read-only flag is what the action sees.
  const readOnly = createSource({ bots: [botA, botB], readOnly: 'Another window owns this team.' })
  const blocked = teamActions({
    call: async (...args) => { calls.push(args); return { items: [], cursor: null } },
    after: promise => promise,
    partFor: id => id,
    roster: readOnly,
    ui: createSource({}),
  })
  await assert.rejects(blocked.handoffChat('a', 'b'), /read-only/)
  assert.deepEqual(calls, [])
})
