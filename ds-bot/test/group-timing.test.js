import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { install, TIMING_LOG_PREFIX } from '../src/host/group-timing.js'

function runtime({ threshold = 5_000, now, wallNow, sink } = {}) {
  const groupOwners = new Map([['session-1', { roomId: 'room-1', botId: 'bot-1' }]])
  const rt = {
    config: { groupTimingThresholdMs: threshold },
    groupOwners,
    roomOf: id => id === 'room-1' ? { name: 'Research room' } : undefined,
    botOf: id => id === 'bot-1' ? { name: 'Writer' } : undefined,
    selfOf: id => id === 'bot-session' ? 'bot-1' : undefined,
  }
  install(rt, { now, wallNow, sink, thresholdMs: threshold })
  return rt
}

const recordsOf = logs => logs.map(line => {
  assert.ok(line.startsWith(TIMING_LOG_PREFIX))
  return JSON.parse(line.slice(TIMING_LOG_PREFIX.length))
})

test('slow group turns log monotonic elapsed time and non-content identifiers', () => {
  const logs = []
  let elapsed = 0
  const rt = runtime({
    threshold: 5_000,
    now: () => elapsed,
    wallNow: () => new Date(1_000 + elapsed),
    sink: line => logs.push(line),
  })

  rt.groupTiming.turnStarted('session-1', 4)
  elapsed = 12_345.6
  rt.groupTiming.turnEnded('session-1', {
    turn: 4,
    exchangeId: 'exchange-123456789',
    reasonKind: 'completed',
    toolCount: 3,
    workToolCount: 2,
    uiToolCount: 1,
  })

  const [record] = recordsOf(logs)
  assert.equal(record.type, 'turn')
  assert.equal(record.scope, 'group')
  assert.equal(record.room, 'Research room')
  assert.equal(record.bot, 'Writer')
  assert.equal(record.turn, 4)
  assert.equal(record.exchange_id, 'exchange-123')
  assert.equal(record.elapsed_ms, 12_345.6)
  assert.equal(record.elapsed_clock, 'monotonic')
  assert.equal(record.reason, 'completed')
  assert.equal(record.tool_count, 3)
  assert.equal('text' in record, false)
})

test('direct Bot turns are labeled separately from group turns', () => {
  const logs = []
  let elapsed = 0
  const rt = runtime({
    threshold: 1_000,
    now: () => elapsed,
    sink: line => logs.push(line),
  })
  rt.groupOwners.clear()

  rt.groupTiming.turnStarted('bot-session', 2)
  elapsed = 1_200
  rt.groupTiming.turnEnded('bot-session', { turn: 2, reasonKind: 'completed' })

  const [record] = recordsOf(logs)
  assert.equal(record.type, 'turn')
  assert.equal(record.scope, 'bot')
  assert.equal(record.bot, 'Writer')
  assert.equal(record.room, undefined)
  assert.equal(record.elapsed_ms, 1_200)
})

test('a turn still in progress emits a live elapsed-time line before its final record', async () => {
  const logs = []
  const startedAt = performance.now()
  const rt = runtime({
    threshold: 5,
    now: () => performance.now() - startedAt,
    sink: line => logs.push(line),
  })

  rt.groupTiming.turnStarted('session-1', 5)
  rt.groupTiming.turnExchange('session-1', 'running-exchange-123')
  await new Promise(resolve => setTimeout(resolve, 20))
  rt.groupTiming.turnEnded('session-1', { turn: 5, reasonKind: 'completed' })

  const records = recordsOf(logs)
  const inProgress = records.find(record => record.type === 'turn_in_progress' && record.state === 'in_progress')
  assert.ok(inProgress && Number.isFinite(inProgress.elapsed_ms) && inProgress.elapsed_ms > 0)
  assert.equal(inProgress.exchange_id, 'running-exch')
  assert.ok(records.some(record => record.type === 'turn' && record.elapsed_clock === 'monotonic'))
})

test('slow group work reports its currently active stage', async () => {
  const logs = []
  const startedAt = performance.now()
  const rt = runtime({
    threshold: 5,
    now: () => performance.now() - startedAt,
    sink: line => logs.push(line),
  })
  const timing = rt.groupTiming.startMemberTurn({ roomId: 'room-1', roomName: 'Research room', botId: 'bot-1', botName: 'Writer' })
  let finishStage
  const stage = timing.measure('prompt_prepare', () => new Promise(resolve => { finishStage = resolve }))
  await new Promise(resolve => setTimeout(resolve, 20))
  finishStage()
  await stage
  timing.finish({ status: 'posted' })

  const progress = recordsOf(logs).find(record => record.type === 'member_turn_in_progress' && record.state === 'in_progress')
  assert.equal(progress.current_stage, 'prompt_prepare')
  assert.ok(Number.isFinite(progress.current_stage_elapsed_ms) && progress.current_stage_elapsed_ms > 0)
})

test('group delivery timing records measured stages and completion state', async () => {
  const logs = []
  let elapsed = 0
  const rt = runtime({
    threshold: 1_000,
    now: () => elapsed,
    wallNow: () => new Date(10_000 + elapsed),
    sink: line => logs.push(line),
  })

  const timing = rt.groupTiming.beginDelivery({
    roomId: 'room-1',
    roomName: 'Research room',
    botId: 'bot-1',
    botName: 'Writer',
    sessionId: 'session-1',
    exchangeId: 'exchange-123456789',
  })
  await timing.measure('capability_setup', async () => { elapsed += 1_200 })
  timing.setStage('session_lease_wait', 180)
  elapsed += 300
  timing.finish({ enqueued: true, failed: false })

  const [record] = recordsOf(logs)
  assert.equal(record.type, 'delivery')
  assert.equal(record.elapsed_ms, 1_500)
  assert.equal(record.stages_ms.capability_setup, 1_200)
  assert.equal(record.stages_ms.session_lease_wait, 180)
  assert.equal(record.enqueued, true)
  assert.equal(record.failed, false)
})

test('turns with no elapsed threshold crossing stay quiet', () => {
  const logs = []
  let elapsed = 0
  const rt = runtime({ threshold: 1_000, now: () => elapsed, sink: line => logs.push(line) })
  rt.groupTiming.turnStarted('session-1', 1)
  elapsed = 999
  rt.groupTiming.turnEnded('session-1', { turn: 1, reasonKind: 'completed' })
  assert.deepEqual(logs, [])
})
