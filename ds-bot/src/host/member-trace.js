// What a group member is doing, step by step.
//
// A member works inside its own hidden group Session, and nothing about that work used to
// reach the screen: the group's transcript shows only what it posted, and the capsule over
// the composer shows one shimmering line. This module reads the steps of the turn the member
// is on — each tool call with the file, command or query it works on — so the user can watch
// the work itself.
//
// Nothing is persisted here. Saved steps come from the member's Session; live model deltas
// stay in a small bounded process-memory buffer and disappear at the turn boundary. A Session
// the host has not loaded answers with no steps: the trace follows work, it does not archive it.

import { stripReasoning } from './text.js'

// Long enough to see where the work went, short enough to stay one screen of reading.
const STEP_MAX = 80
const TEXT_MAX = 240
const THOUGHT_MAX = 400

// A gateway that inlines reasoning writes it as <think> spans inside a text block. The
// transcript strips them; the trace shows them, quieter and apart from the narration, since
// "what is it thinking" is the question a watcher is asking. Extraction is for display only,
// so a span inside a code block costs a stray row, never a wrong narration — that one still
// goes through the host's own stripReasoning.
const THINK_SPAN = /<think\b[^>]*>([\s\S]*?)<\/think\s*>/gi

const STREAM_THINK_SPAN = /<think\b[^>]*>([\s\S]*?)(?:<\/think\s*>|$)/gi
const STREAM_ATTEMPTS_MAX = 12
const STREAM_BLOCKS_MAX = 16
const STREAM_BLOCK_TEXT_MAX = 800

// A signature block is for the model, not the reader. Match the Bot chat's treatment,
// including an unfinished opening tag while the provider is still streaming it.
const visibleReasoning = (text) => {
  if (text[0] !== '<') return text
  if ('<signature>'.startsWith(text)) return ''
  if (!text.startsWith('<signature>')) return text
  const end = text.indexOf('</signature>')
  return end === -1 ? '' : text.slice(end + '</signature>'.length).replace(/^(\r?\n)+/, '')
}

const thoughtsOf = (text, { partial = false } = {}) => {
  const out = []
  const pattern = partial ? STREAM_THINK_SPAN : THINK_SPAN
  for (const match of String(text ?? '').matchAll(pattern)) {
    // A stream can end this poll halfway through a closing tag; do not show that
    // protocol fragment as if it were part of the thought.
    const said = match[1].replace(partial ? /<\/?think\b[^>]*$/i : /$^/, '').trim()
    if (said !== '') out.push(said.slice(0, THOUGHT_MAX))
  }
  return out
}

const blocksOf = (content) => (Array.isArray(content) ? content : [])

const thoughtsOfBlocks = (content) => blocksOf(content).flatMap(block => {
  if (block?.type === 'reasoning') {
    const text = typeof block.text === 'string' ? block.text : typeof block.thinking === 'string' ? block.thinking : ''
    const said = visibleReasoning(text).trim()
    return said === '' ? [] : [said.slice(0, THOUGHT_MAX)]
  }
  return block?.type === 'text' && typeof block.text === 'string' ? thoughtsOf(block.text) : []
})

// The narration a message carries, reasoning markup aside.
const textOfBlocks = (content) => blocksOf(content)
  .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text.trim() : ''))
  .filter(Boolean)
  .join('\n\n')

const argsOf = (raw) => {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

const firstString = (args, keys) => keys
  .map(key => args?.[key])
  .find(value => typeof value === 'string' && value.trim() !== '')
  ?.replace(/\s+/g, ' ')
  .trim()

// The same keys the host's own doing-line reads (`doingOf` in turns.js), so a call is
// described the same way in the trace and in the capsule over the composer. A shell call
// adds the command it runs: the capsule leans on the call's description there, while a
// trace that lists the work itself should name the command.
export const callTargetOf = (args) => {
  const path = firstString(args, ['file_path', 'path'])
  const url = firstString(args, ['url'])
  let site
  try { site = url === undefined ? undefined : new URL(url).host } catch { site = undefined }
  return (path?.split(/[\\/]/).filter(Boolean).at(-1)
    ?? firstString(args, ['command'])
    ?? firstString(args, ['query', 'pattern'])
    ?? site)?.slice(0, 80)
}

const failedResult = (data) => {
  const message = data?.message
  return message?.isError === true || data?.isError === true || data?.ok === false || data?.error !== undefined
}

// The steps of the last turn in an event log. Pure, so a test can hand it events without a
// host: `working` says whether that turn is still running, which decides whether a call that
// never answered reads as still running or as cut off by the end of the turn.
export function traceOfEvents(events, { working = false, max = STEP_MAX } = {}) {
  const list = Array.isArray(events) ? events : []
  // The last turn only: the question is what the member is doing now, not its history.
  const start = list.findLastIndex(event => event?.type === 'turn/start')
  const window = start === -1 ? list : list.slice(start)
  const steps = []
  const running = new Map()
  let since
  let ended = false
  let current
  for (const event of window) {
    const time = typeof event?.time === 'number' ? event.time : undefined
    switch (event?.type) {
      case 'turn/start':
        since = time
        break
      case 'user/message':
        since ??= time
        break
      case 'assistant/message': {
        const content = event.data?.message?.content
        const raw = textOfBlocks(content)
        const thoughts = thoughtsOfBlocks(content)
        if (raw === '' && thoughts.length === 0) break
        const messageStep = Number.isInteger(event.data?.step) ? event.data.step : undefined
        // Reasoning first, then what the message actually says: it thought before it spoke.
        for (const thought of thoughts) {
          steps.push({ kind: 'thought', id: `think-${steps.length}`, text: thought, ...(time === undefined ? {} : { time }), ...(messageStep === undefined ? {} : { step: messageStep }) })
        }
        const text = stripReasoning(raw).trim()
        if (text === '') break
        current = text.slice(0, TEXT_MAX)
        // A message that also calls a tool narrates what it is about to do: it stays the
        // step until its calls answer, then the calls speak for themselves.
        steps.push({ kind: 'note', id: `note-${steps.length}`, text: current, ...(time === undefined ? {} : { time }), ...(messageStep === undefined ? {} : { step: messageStep }) })
        break
      }
      case 'tool/call': {
        const name = String(event.data?.name ?? '').trim()
        if (name === '') break
        const args = argsOf(event.data?.arguments)
        const note = firstString(args, ['description', 'justification'])
        const target = callTargetOf(args)
        const seq = typeof event.seq === 'number' ? event.seq : steps.length
        const step = {
          kind: 'tool',
          id: `call-${seq}`,
          name,
          status: 'running',
          ...(time === undefined ? {} : { time }),
          ...(note === undefined ? {} : { note: note.slice(0, 120) }),
          ...(target === undefined ? {} : { target }),
        }
        steps.push(step)
        // Only a call that named itself can be answered: an unnamed result belongs to no row.
        if (event.data?.callId !== undefined) running.set(event.data.callId, step)
        current = undefined
        break
      }
      case 'tool/result': {
        const step = running.get(event.data?.callId)
        running.delete(event.data?.callId)
        if (step === undefined) break
        step.status = failedResult(event.data) ? 'failed' : 'done'
        if (time !== undefined && step.time !== undefined) step.ms = Math.max(0, time - step.time)
        break
      }
      case 'turn/end':
        ended = true
        break
      default:
        break
    }
  }
  // A turn that ended leaves nothing running; one still going may genuinely have a call in
  // flight, and that call is what the trace shows as happening right now.
  if (ended || !working) for (const step of running.values()) step.status = ended ? 'done' : 'interrupted'
  const kept = steps.length > max ? steps.slice(-max) : steps
  return {
    ...(since === undefined ? {} : { since }),
    steps: kept,
    ...(current === undefined || !working ? {} : { current }),
    ...(steps.length > max ? { cut: true } : {}),
  }
}

const streamStepsOf = (stream) => {
  const out = []
  for (const attempt of stream?.attempts ?? []) {
    const blocks = [...attempt.blocks.entries()].sort(([a], [b]) => a - b)
    for (const [index, block] of blocks) {
      const time = block.time ?? attempt.startedAt
      const meta = {
        ...(time === undefined ? {} : { time }),
        ...(attempt.step === undefined ? {} : { step: attempt.step }),
        ...(attempt.active ? { status: 'running' } : {}),
      }
      if (block.kind === 'reasoning') {
        const text = visibleReasoning(block.text).trim().slice(0, THOUGHT_MAX)
        if (text !== '') out.push({
          step: { kind: 'thought', id: `stream-${attempt.key}-${index}-thought`, text, ...meta },
          attempt,
        })
        continue
      }
      if (block.kind !== 'text') continue
      const thoughts = thoughtsOf(block.text, { partial: true })
      for (const [thoughtIndex, text] of thoughts.entries()) out.push({
        step: { kind: 'thought', id: `stream-${attempt.key}-${index}-think-${thoughtIndex}`, text, ...meta },
        attempt,
      })
      const text = stripReasoning(block.text).trim().slice(0, TEXT_MAX)
      if (text !== '') out.push({
        step: { kind: 'note', id: `stream-${attempt.key}-${index}-note`, text, ...meta },
        attempt,
      })
    }
  }
  return out
}

const samePrefix = (a, b) => typeof a === 'string' && typeof b === 'string'
  && a !== '' && b !== '' && (a.startsWith(b) || b.startsWith(a))

const withStreamSteps = (trace, stream) => {
  const merged = (trace.steps ?? []).map(step => ({ step, source: 'event' }))
  for (const item of streamStepsOf(stream)) {
    const duplicate = merged.some(({ step, source }) => source === 'event'
      && step.kind === item.step.kind
      && ((typeof step.time === 'number' && step.time >= item.attempt.startedAt)
        || (step.time === undefined && item.attempt.step !== undefined && step.step === item.attempt.step))
      && samePrefix(step.text, item.step.text))
    if (duplicate) continue
    const next = merged.findIndex(({ step, source }) => {
      if (typeof step.time !== 'number' || typeof item.step.time !== 'number') return false
      return step.time > item.step.time || (step.time === item.step.time && source === 'event')
    })
    merged.splice(next === -1 ? merged.length : next, 0, { step: item.step, source: 'stream' })
  }
  const steps = merged.map(item => item.step)
  const cut = trace.cut === true || steps.length > STEP_MAX
  return {
    ...trace,
    steps: steps.length > STEP_MAX ? steps.slice(-STEP_MAX) : steps,
    ...(cut ? { cut: true } : {}),
  }
}

const sessionOf = (rt, roomId, botId) => {
  const room = rt.roomOf?.(roomId)
  if (room === undefined || room === null) return { room: undefined, sessionId: undefined }
  const id = room.sessions?.[botId]
  return { room, sessionId: typeof id === 'string' && id !== '' ? id : undefined }
}

export function install(rt) {
  // Reasoning/text deltas are transient DSH stream frames, not Session events. Keep a
  // bounded, per-group-Session view so the polling trace can show them before a tool runs.
  // Nothing is persisted, and a turn boundary or released Session drops the copy.
  const streams = new Map()
  let nextAttemptKey = 0
  const groupSession = id => typeof id === 'string' && id !== '' && rt.groupOwners?.has?.(id) === true
  const clearStream = id => { if (typeof id === 'string') streams.delete(id) }
  const kindOfBlock = type => type === 'reasoning' ? 'reasoning' : type === 'text' ? 'text' : undefined
  const blockIndex = (chunk, kind) => Number.isInteger(chunk?.index) && chunk.index >= 0
    ? chunk.index
    : kind === 'text' ? 1 : 0
  const ensureBlock = (attempt, index) => {
    let block = attempt.blocks.get(index)
    if (block === undefined) {
      if (attempt.blocks.size >= STREAM_BLOCKS_MAX) return undefined
      block = { text: '', kind: undefined }
      attempt.blocks.set(index, block)
    }
    return block
  }
  const onAssistantStream = ({ agent, frame } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (!groupSession(id) || frame === null || typeof frame !== 'object') return
    if (frame.type === 'start') {
      const turn = Number.isInteger(frame.turn) ? frame.turn : undefined
      let stream = streams.get(id)
      if (stream === undefined || (turn !== undefined && stream.turn !== undefined && turn !== stream.turn)) {
        stream = { turn, attempts: [] }
      } else if (turn !== undefined) {
        stream.turn = turn
      }
      const previous = stream.attempts.at(-1)
      if (previous !== undefined) previous.active = false
      const attempt = {
        key: ++nextAttemptKey,
        attemptId: frame.attemptId,
        turn: turn ?? stream.turn,
        step: Number.isInteger(frame.step) ? frame.step : undefined,
        startedAt: Date.now(),
        active: true,
        blocks: new Map(),
      }
      stream.attempts.push(attempt)
      if (stream.attempts.length > STREAM_ATTEMPTS_MAX) stream.attempts.shift()
      streams.set(id, stream)
      return
    }
    const stream = streams.get(id)
    if (stream === undefined) return
    const attempt = frame.attemptId === undefined
      ? stream.attempts.at(-1)
      : stream.attempts.findLast(item => item.attemptId === frame.attemptId)
    if (attempt === undefined || (Number.isInteger(frame.turn) && attempt.turn !== undefined && frame.turn !== attempt.turn)) return
    if (frame.type === 'end') {
      attempt.active = false
      return
    }
    if (frame.type !== 'chunk' || frame.chunk === null || typeof frame.chunk !== 'object') return
    const chunk = frame.chunk
    if (chunk.type === 'block-start') {
      const kind = kindOfBlock(chunk.blockType)
      if (kind === undefined) return
      const block = ensureBlock(attempt, blockIndex(chunk, kind))
      if (block !== undefined) block.kind = kind
      return
    }
    if (chunk.type === 'block-end') {
      const kind = kindOfBlock(chunk.block?.type)
      if (kind === undefined) return
      const block = ensureBlock(attempt, blockIndex(chunk, kind))
      if (block === undefined) return
      block.kind = kind
      const text = typeof chunk.block?.text === 'string' ? chunk.block.text : ''
      if (text !== '') {
        block.text = text.slice(0, STREAM_BLOCK_TEXT_MAX)
        block.time ??= Date.now()
      }
      return
    }
    const kind = chunk.type === 'reasoning-delta' ? 'reasoning' : chunk.type === 'text-delta' ? 'text' : undefined
    if (kind === undefined || typeof chunk.text !== 'string' || chunk.text === '') return
    const block = ensureBlock(attempt, blockIndex(chunk, kind))
    if (block === undefined) return
    block.kind = kind
    block.time ??= Date.now()
    const room = STREAM_BLOCK_TEXT_MAX - block.text.length
    if (room > 0) block.text += chunk.text.slice(0, room)
  }
  const onSessionEvent = (session, event) => {
    const id = session?.id
    if (typeof id !== 'string' || id === '') return
    if (event?.type === 'turn/start' || event?.type === 'turn/end') clearStream(id)
  }
  rt.ctx?.on?.('agent/assistant-stream', onAssistantStream)
  rt.ctx?.on?.('session/event', onSessionEvent)
  rt.ctx?.on?.('agent/disposed', ({ agent } = {}) => clearStream(agent?.id ?? agent?.session?.id))
  rt.onSessionReleased?.(clearStream)

  // A group member's trace: who it is, whether it is working, and the steps of its turn.
  rt.memberTrace = (roomId, botId) => {
    const { room, sessionId } = sessionOf(rt, roomId, botId)
    const bot = rt.botOf?.(botId)
    const member = room?.members?.includes(botId) === true
    const base = {
      botId,
      ...(typeof bot?.name === 'string' ? { name: bot.name } : {}),
      ...(room === undefined ? {} : { roomId: room.id, roomName: room.name }),
      member,
      working: false,
      steps: [],
    }
    if (sessionId === undefined) return base
    const stream = member && groupSession(sessionId) ? streams.get(sessionId) : undefined
    const streamWorking = stream?.attempts.at(-1)?.active === true
    const working = rt.live?.get?.(sessionId)?.turn !== undefined || streamWorking
    const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
    const events = agent?.session?.snapshotEvents?.() ?? agent?.session?.events
    const trace = traceOfEvents(events, { working })
    return { ...base, sessionId, working, ...(stream === undefined ? trace : withStreamSteps(trace, stream)) }
  }
}
