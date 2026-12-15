// What a group member is doing, step by step.
//
// A member works inside its own hidden group Session, and nothing about that work used to
// reach the screen: the group's transcript shows only what it posted, and the capsule over
// the composer shows one shimmering line. This module reads the steps of the turn the member
// is on — each tool call with the file, command or query it works on — so the user can watch
// the work itself.
//
// Nothing here is stored. The steps come from the member's Session as DSH already keeps it,
// so there is no second copy of the work and nothing to clean up. A Session the host has
// not loaded answers with no steps: the trace follows the live work, it does not archive it.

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

const thoughtsOf = (text) => {
  const out = []
  for (const match of String(text ?? '').matchAll(THINK_SPAN)) {
    const said = match[1].trim()
    if (said !== '') out.push(said.slice(0, THOUGHT_MAX))
  }
  return out
}

const blocksOf = (content) => (Array.isArray(content) ? content : [])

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
        const raw = textOfBlocks(event.data?.message?.content)
        if (raw === '') break
        // Reasoning first, then what the message actually says: it thought before it spoke.
        for (const thought of thoughtsOf(raw)) {
          steps.push({ kind: 'thought', id: `think-${steps.length}`, text: thought, ...(time === undefined ? {} : { time }) })
        }
        const text = stripReasoning(raw).trim()
        if (text === '') break
        current = text.slice(0, TEXT_MAX)
        // A message that also calls a tool narrates what it is about to do: it stays the
        // step until its calls answer, then the calls speak for themselves.
        steps.push({ kind: 'note', id: `note-${steps.length}`, text: current, ...(time === undefined ? {} : { time }) })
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

const sessionOf = (rt, roomId, botId) => {
  const room = rt.roomOf?.(roomId)
  if (room === undefined || room === null) return { room: undefined, sessionId: undefined }
  const id = room.sessions?.[botId]
  return { room, sessionId: typeof id === 'string' && id !== '' ? id : undefined }
}

export function install(rt) {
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
    const working = rt.live?.get?.(sessionId)?.turn !== undefined
    const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
    const events = agent?.session?.snapshotEvents?.() ?? agent?.session?.events
    return { ...base, sessionId, working, ...traceOfEvents(events, { working }) }
  }
}
