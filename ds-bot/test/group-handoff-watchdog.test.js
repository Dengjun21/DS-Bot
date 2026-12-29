import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { loopTurn } from './relay-rows.js'

// Minimal group runtime to exercise the real session-event hooks without starting a model.
const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {} },
  },
  agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
})

async function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-handoff-watchdog-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = sessionId => {
    if (!agents.has(sessionId)) {
      const calls = []
      const inbox = { nextTurn: [], nextStep: [], remove() { return false } }
      agents.set(sessionId, {
        session: { id: sessionId }, calls, inbox,
        followup(message, options) { calls.push({ content: message.content, source: message.source, options }) },
        steer(message, options) { calls.push({ content: message.content, source: message.source, options }) },
        cancel() {},
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'new-session' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const register = ctx.connection.fetch.register
  let route
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, seq: ++seq, data })
    }
  }
  const begin = (sessionId, text, source = { kind: 'user' }) => {
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: [{ type: 'text', text }], source })
    return turn
  }
  const answer = (sessionId, text) => emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] } })
  const finish = (sessionId, turn, kind = 'completed') => emit(sessionId, 'turn/end', { turn, reason: { kind } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  await call('state', {})
  return { rt, ctx, home, agentOf, begin, answer, finish }
}

const until = async (check, ms = 5000) => {
  const stop = Date.now() + ms
  let result = await check()
  while (!result && Date.now() < stop) {
    await loopTurn(20)
    result = await check()
  }
  assert.ok(result, 'condition not reached')
  return result
}

test('only a completed untracked room turn creates a deduplicated admin confirmation alert', async t => {
  const host = await start(t)
  const sourceText = 'I cannot proceed until Writer reviews the patch.'
  let classifications = 0
  host.rt.jevHandoffClassifier = async input => {
    classifications += 1
    assert.equal(input.text, sourceText)
    return { classification: 'pending_dependency', evidence: 'until Writer reviews the patch', target: 'Writer' }
  }

  const turn = host.begin('gb', 'Please review the patch.')
  host.answer('gb', sourceText)
  assert.equal(classifications, 0, 'partial assistant output is not a completion signal')
  const beforeCompletion = host.rt.existingCoordDb()
  assert.equal(beforeCompletion?.listHandoffAlerts?.().length ?? 0, 0)

  host.finish('gb', turn)
  const alert = await until(() => {
    const current = host.rt.existingCoordDb()?.listHandoffAlerts?.()[0]
    return current?.wakeStatus === 'delivered' ? current : undefined
  })
  assert.equal(classifications, 1)
  assert.equal(alert.classification, 'pending_dependency')
  assert.equal(alert.roomId, 'r1')
  assert.equal(alert.sourceBotId, 'b')
  assert.equal(alert.targetBotId, 'b')
  assert.equal(alert.evidence, 'until Writer reviews the patch')
  assert.equal(alert.wakeStatus, 'delivered')
  assert.equal(host.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', limit: null }).length, 0, 'Jev must never create assignment work')

  const wakeKey = `handoff-alert:${alert.alertId}`
  const wake = host.agentOf('ga').calls.filter(message => message.source?.exchangeId === wakeKey)
  assert.equal(wake.length, 1)
  assert.equal(wake[0].source.role, 'room')
  assert.equal(wake[0].source.transferId, wakeKey)
  assert.equal(wake[0].options.idempotencyKey, wakeKey)
  assert.match(wake[0].content[0].text, /only an advisory confirmation alert, not an assignment/i)
  assert.match(wake[0].content[0].text, /until Writer reviews the patch/)

  // An admin's response to the wake is not a new candidate handoff.
  const adminTurn = host.begin('ga', 'Please confirm the alert.', wake[0].source)
  host.answer('ga', 'The task is complete.')
  host.finish('ga', adminTurn)
  await loopTurn(50)
  assert.equal(classifications, 1)

  // The same completed event can be replayed after a crash: the stable DB key
  // returns the original record and the delivered wake is not sent again.
  const duplicate = await host.rt.checkUntrackedGroupHandoff({ sessionId: 'gb', turn, text: sourceText })
  assert.equal(duplicate.alertId, alert.alertId)
  assert.equal(classifications, 2)
  assert.equal(host.agentOf('ga').calls.filter(message => message.source?.exchangeId === wakeKey).length, 1)
})

test('durable tracked room work suppresses Jev classification', async t => {
  const host = await start(t)
  let classifications = 0
  host.rt.jevHandoffClassifier = async () => {
    classifications += 1
    return { classification: 'pending_dependency', evidence: 'Waiting on Writer', target: 'Writer' }
  }
  host.rt.coordDb.createWork({ botId: 'b', kind: 'room_work', roomId: 'r1', title: 'tracked delegation' })

  const turn = host.begin('gb', 'Please check the current task.')
  host.answer('gb', 'Waiting on Writer before I can continue.')
  host.finish('gb', turn)
  await loopTurn(50)
  assert.equal(classifications, 0)
  assert.deepEqual(host.rt.coordDb.listHandoffAlerts({ roomId: 'r1' }), [])
})

test('failed admin wakes are durable, retried with the same delivery key, and surfaced after exhaustion', async t => {
  const host = await start(t)
  const sourceText = 'I am blocked until Writer reviews this change.'
  host.rt.jevHandoffClassifier = async () => ({
    classification: 'pending_dependency', evidence: 'until Writer reviews this change', target: 'Writer',
  })
  let wakeAttempts = 0
  const deliveryKeys = []
  host.rt.deliver = async message => {
    deliveryKeys.push(message.idempotencyKey)
    wakeAttempts += 1
    if (wakeAttempts < 3) throw new Error('temporary admin session failure')
    host.agentOf('ga').calls.push({ source: { exchangeId: message.exchangeId, role: message.role }, content: [{ type: 'text', text: message.text }], options: { idempotencyKey: message.idempotencyKey } })
  }

  const alert = await host.rt.checkUntrackedGroupHandoff({ sessionId: 'gb', turn: 1, text: sourceText })
  assert.ok(alert)
  let current = host.rt.coordDb.getHandoffAlert(alert.alertId)
  assert.equal(current.wakeStatus, 'pending')
  assert.equal(current.attempts, 1)
  assert.match(current.lastError, /temporary admin session failure/)
  assert.equal(host.rt.inboxView().items.some(item => item.ref === alert.alertId && item.surface === 'watchdog'), true)

  await host.rt.retryGroupHandoffAlerts({ now: current.nextAttemptAt })
  current = host.rt.coordDb.getHandoffAlert(alert.alertId)
  assert.equal(current.wakeStatus, 'pending')
  assert.equal(current.attempts, 2)

  await host.rt.retryGroupHandoffAlerts({ now: current.nextAttemptAt })
  current = host.rt.coordDb.getHandoffAlert(alert.alertId)
  assert.equal(wakeAttempts, 3)
  assert.equal(new Set(deliveryKeys.slice(0, 3)).size, 1, 'retries use the stable alert delivery key')
  assert.equal(current.wakeStatus, 'delivered')
  assert.equal(host.rt.inboxView().items.some(item => item.ref === alert.alertId), false)

  // Re-run a new alert with an unreachable admin. Exhaustion becomes a visible
  // follow-up instead of an endlessly retried or silently lost wake.
  const otherText = 'I cannot continue until the admin checks the external result.'
  host.rt.jevHandoffClassifier = async () => ({
    classification: 'pending_dependency', evidence: 'until the admin checks the external result', target: 'admin',
  })
  host.rt.deliver = async () => { throw new Error('admin remains unavailable') }
  const second = await host.rt.checkUntrackedGroupHandoff({ sessionId: 'gb', turn: 2, text: otherText })
  assert.ok(second)
  let exhausted = host.rt.coordDb.getHandoffAlert(second.alertId)
  for (let i = 0; i < 2; i += 1) {
    await host.rt.retryGroupHandoffAlerts({ now: exhausted.nextAttemptAt })
    exhausted = host.rt.coordDb.getHandoffAlert(second.alertId)
  }
  assert.equal(exhausted.wakeStatus, 'failed')
  assert.equal(exhausted.attempts, 3)
  assert.equal(exhausted.lastError, 'admin remains unavailable')
  const visible = host.rt.inboxView().items.find(item => item.ref === second.alertId)
  assert.equal(visible?.surface, 'watchdog')
  assert.match(visible?.text ?? '', /after 3 attempts/)
  assert.match(visible?.text ?? '', /follow up/)
})
