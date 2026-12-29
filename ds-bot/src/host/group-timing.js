// Copyable elapsed-time diagnostics for slow Bot and group turns.
// Durations use performance.now() (monotonic); log timestamps are wall-clock UTC.
import { performance } from 'node:perf_hooks'

export const TIMING_LOG_PREFIX = 'DS-BOT-TIMING '
const DEFAULT_THRESHOLD_MS = 10_000
const PROGRESS_INTERVAL_MS = 30_000
const MAX_TIMER_DELAY_MS = 2_147_000_000
const MAX_ACTIVE_TURNS = 1_024
const roundMs = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : undefined
const shortId = value => typeof value === 'string' && value !== '' ? value.slice(0, 12) : undefined
const cleanLabel = value => typeof value === 'string' && value !== ''
  ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100)
  : undefined

export function install(rt, {
  now = () => performance.now(),
  wallNow = () => new Date(),
  sink = line => console.info(line),
  thresholdMs: thresholdOverride,
} = {}) {
  const envThreshold = process.env.DS_BOT_GROUP_TIMING_THRESHOLD_MS
  const rawThreshold = thresholdOverride ?? (envThreshold !== undefined && envThreshold.trim() !== ''
    ? envThreshold
    : rt.config?.groupTimingThresholdMs)
  const parsedThreshold = rawThreshold === undefined || rawThreshold === null || String(rawThreshold).trim() === ''
    ? DEFAULT_THRESHOLD_MS
    : Number(rawThreshold)
  const thresholdMs = Number.isFinite(parsedThreshold) && parsedThreshold >= 0
    ? parsedThreshold
    : DEFAULT_THRESHOLD_MS
  const activeTurns = new Map()
  const activeTasks = new Set()

  const timestamp = () => {
    try {
      const value = wallNow()
      if (value instanceof Date) return value.toISOString()
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value).slice(0, 80) : date.toISOString()
    } catch {
      return new Date().toISOString()
    }
  }
  const write = record => {
    try {
      sink(`${TIMING_LOG_PREFIX}${JSON.stringify({ at: timestamp(), threshold_ms: thresholdMs, ...record })}`)
    } catch {
      // Timing output must never change a turn's behavior.
    }
  }
  const clearTimer = record => {
    if (record?.timer !== undefined) clearTimeout(record.timer)
    if (record !== undefined) record.timer = undefined
  }
  const progress = (record, type) => {
    const schedule = delay => {
      record.timer = setTimeout(() => {
        if (!record.active) return
        const elapsedMs = roundMs(now() - record.startedAt)
        let currentStage
        if (record.activeStages !== undefined) {
          for (const stage of record.activeStages.values()) currentStage = stage
        }
        if (elapsedMs >= thresholdMs) {
          write({
            type,
            state: 'in_progress',
            ...record.fields,
            elapsed_ms: elapsedMs,
            elapsed_clock: 'monotonic',
            ...(record.started_at !== undefined ? { started_at: record.started_at } : {}),
            ...(currentStage !== undefined ? {
              current_stage: currentStage.name,
              current_stage_elapsed_ms: roundMs(now() - currentStage.startedAt),
            } : {}),
            ...(Object.keys(record.stages ?? {}).length > 0 ? { stages_ms: { ...record.stages } } : {}),
          })
        }
        schedule(Math.min(MAX_TIMER_DELAY_MS, Math.max(PROGRESS_INTERVAL_MS, thresholdMs)))
      }, Math.min(MAX_TIMER_DELAY_MS, delay))
      record.timer.unref?.()
    }
    schedule(Math.max(1, thresholdMs))
  }
  const identityOf = sessionId => {
    try {
      const owner = rt.groupOwners?.get(sessionId)
      if (owner !== undefined) {
        const room = rt.roomOf?.(owner.roomId)
        const bot = rt.botOf?.(owner.botId)
        return {
          scope: 'group',
          ...(cleanLabel(room?.name) !== undefined ? { room: cleanLabel(room.name) } : {}),
          ...(cleanLabel(bot?.name) !== undefined ? { bot: cleanLabel(bot.name) } : {}),
          ...(shortId(owner.roomId) !== undefined ? { room_id: shortId(owner.roomId) } : {}),
          ...(shortId(owner.botId) !== undefined ? { bot_id: shortId(owner.botId) } : {}),
          ...(shortId(sessionId) !== undefined ? { session_id: shortId(sessionId) } : {}),
        }
      }
      const botId = rt.selfOf?.(sessionId)
      const bot = typeof botId === 'string' ? rt.botOf?.(botId) : undefined
      if (bot === undefined) return undefined
      return {
        scope: 'bot',
        ...(cleanLabel(bot.name) !== undefined ? { bot: cleanLabel(bot.name) } : {}),
        ...(shortId(botId) !== undefined ? { bot_id: shortId(botId) } : {}),
        ...(shortId(sessionId) !== undefined ? { session_id: shortId(sessionId) } : {}),
      }
    } catch {
      return undefined
    }
  }
  const taskFields = ({ roomId, roomName, botId, botName, sessionId, exchangeId } = {}) => ({
    scope: 'group',
    ...(cleanLabel(roomName) !== undefined ? { room: cleanLabel(roomName) } : {}),
    ...(cleanLabel(botName) !== undefined ? { bot: cleanLabel(botName) } : {}),
    ...(shortId(roomId) !== undefined ? { room_id: shortId(roomId) } : {}),
    ...(shortId(botId) !== undefined ? { bot_id: shortId(botId) } : {}),
    ...(shortId(sessionId) !== undefined ? { session_id: shortId(sessionId) } : {}),
    ...(shortId(exchangeId) !== undefined ? { exchange_id: shortId(exchangeId) } : {}),
  })
  const setStage = (record, name, duration) => {
    const key = cleanLabel(name)
    const value = roundMs(duration)
    if (key !== undefined && value !== undefined) record.stages[key] = value
  }
  const beginStage = (record, name) => {
    const key = cleanLabel(name)
    if (key === undefined) return undefined
    const stage = { id: ++record.nextStageId, name: key, startedAt: now() }
    record.activeStages.set(stage.id, stage)
    return stage
  }
  const endStage = (record, stage) => {
    if (stage === undefined) return
    record.activeStages.delete(stage.id)
    setStage(record, stage.name, now() - stage.startedAt)
  }
  const startTask = (type, fields) => {
    const record = {
      active: true,
      type,
      fields,
      startedAt: now(),
      started_at: timestamp(),
      stages: {},
      activeStages: new Map(),
      nextStageId: 0,
      timer: undefined,
    }
    activeTasks.add(record)
    progress(record, `${type}_in_progress`)
    return {
      now,
      setStage: (name, duration) => setStage(record, name, duration),
      annotate: fields => {
        if (fields === null || typeof fields !== 'object') return
        for (const [key, value] of Object.entries(fields)) {
          if (value !== undefined) record.fields[key] = value
        }
      },
      measure: async (name, work) => {
        const stage = beginStage(record, name)
        try {
          return await work()
        } finally {
          endStage(record, stage)
        }
      },
      measureSync: (name, work) => {
        const stage = beginStage(record, name)
        try {
          return work()
        } finally {
          endStage(record, stage)
        }
      },
      finish: extra => {
        if (!record.active) return
        record.active = false
        clearTimer(record)
        activeTasks.delete(record)
        const elapsedMs = roundMs(now() - record.startedAt)
        if (elapsedMs >= thresholdMs) {
          write({
            type,
            ...record.fields,
            ...(extra !== undefined && typeof extra === 'object' ? extra : {}),
            elapsed_ms: elapsedMs,
            elapsed_clock: 'monotonic',
            stages_ms: { ...record.stages },
            started_at: record.started_at,
          })
        }
      },
    }
  }

  const turnStarted = (sessionId, turn) => {
    const fields = identityOf(sessionId)
    if (fields === undefined) return
    const previous = activeTurns.get(sessionId)
    clearTimer(previous)
    const record = {
      active: true,
      startedAt: now(),
      started_at: timestamp(),
      turn: Number.isInteger(turn) ? turn : undefined,
      fields: {
        ...fields,
        ...(Number.isInteger(turn) ? { turn } : {}),
      },
      timer: undefined,
    }
    activeTurns.delete(sessionId)
    activeTurns.set(sessionId, record)
    while (activeTurns.size > MAX_ACTIVE_TURNS) {
      const oldestId = activeTurns.keys().next().value
      clearTimer(activeTurns.get(oldestId))
      activeTurns.delete(oldestId)
    }
    progress(record, 'turn_in_progress')
  }

  const turnExchange = (sessionId, exchangeId) => {
    const record = activeTurns.get(sessionId)
    if (record !== undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      record.fields.exchange_id = shortId(exchangeId)
    }
  }

  const turnEnded = (sessionId, {
    turn,
    exchangeId,
    durationMs,
    reasonKind,
    toolCount,
    workToolCount,
    uiToolCount,
  } = {}) => {
    const pending = activeTurns.get(sessionId)
    activeTurns.delete(sessionId)
    const matches = pending !== undefined
      && (!Number.isInteger(turn) || !Number.isInteger(pending.turn) || pending.turn === turn)
    const active = matches ? pending : undefined
    clearTimer(pending)
    const identity = active?.fields ?? identityOf(sessionId)
    if (identity === undefined) return
    const elapsedMs = active !== undefined
      ? roundMs(now() - active.startedAt)
      : roundMs(durationMs)
    if (elapsedMs === undefined || elapsedMs < thresholdMs) return
    write({
      type: 'turn',
      ...identity,
      ...(Number.isInteger(turn) ? { turn } : {}),
      ...(shortId(exchangeId) !== undefined ? { exchange_id: shortId(exchangeId) } : {}),
      ...(cleanLabel(reasonKind) !== undefined ? { reason: cleanLabel(reasonKind) } : {}),
      ...(Number.isFinite(toolCount) ? { tool_count: toolCount } : {}),
      ...(Number.isFinite(workToolCount) ? { work_tool_count: workToolCount } : {}),
      ...(Number.isFinite(uiToolCount) ? { ui_tool_count: uiToolCount } : {}),
      elapsed_ms: elapsedMs,
      elapsed_clock: active !== undefined ? 'monotonic' : 'event_duration_fallback',
      ...(active?.started_at !== undefined ? { started_at: active.started_at } : {}),
    })
  }

  try {
    rt.ctx?.effect?.(() => () => {
      for (const record of activeTurns.values()) {
        record.active = false
        clearTimer(record)
      }
      activeTurns.clear()
      for (const record of activeTasks) {
        record.active = false
        clearTimer(record)
      }
      activeTasks.clear()
    }, 'ds-bot: slow-turn timing')
  } catch { /* diagnostic cleanup must not prevent startup */ }

  rt.groupTiming = {
    turnStarted,
    turnExchange,
    turnEnded,
    startMemberTurn: fields => startTask('member_turn', taskFields(fields)),
    beginDelivery: fields => startTask('delivery', taskFields(fields)),
  }
}
