import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BotMark, colorOf, toolState } from './mark.js'
import { inkText } from './inks.js'
import { Elapsed, workPhrase } from './cells.js'
import { useEscape } from './overlay-hooks.js'
import { t } from './i18n.js'

// The work a group member is doing, step by step, in the panel the group itself uses —
// the same way a run you open shows what it did. The Session stays hidden and read-only:
// this pane never writes a message into a member's work.
const SHEET_EXIT_MS = 220
const POLL_MS = 500
const POLL_IDLE_MS = 3000
const POLL_HIDDEN_MS = 6000
const EMPTY_STEPS = []

// A step reads with the vocabulary the capsule over the composer already uses, so the same
// call is not described two ways. The call's own description rides underneath as the note
// instead of standing in for the line: a row that said the same thing twice said nothing.
const phraseOf = (step) => step.kind === 'note' || step.kind === 'thought'
  ? step.text
  : workPhrase({ tool: step.name, ...(step.target === undefined ? {} : { target: step.target }) })

const stateOf = (step) => step.kind === 'note' || step.kind === 'thought' ? 'thinking' : toolState(step.name ?? '')

const msLabel = (ms) => (ms === undefined ? null : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`)

function Step({ step }) {
  const failed = step.status === 'failed'
  const running = step.status === 'running'
  const phrase = phraseOf(step)
  return h('div', {
    className: 'bt-mw-step',
    'data-kind': step.kind,
    'data-state': failed ? 'failed' : running ? 'running' : undefined,
  },
  h('span', { className: 'bt-mw-step-dot', 'aria-hidden': true }),
  h('span', { className: 'bt-mw-step-body' },
    h('span', { className: 'bt-mw-step-line' },
      phrase,
      // The dot already carries the colour; the word carries the outcome.
      failed ? h('span', { className: 'bt-mw-step-tag' }, t('Failed')) : null),
    step.kind === 'tool' && step.note !== undefined && step.note !== phrase
      ? h('span', { className: 'bt-mw-step-note' }, step.note)
      : null),
  msLabel(step.ms) === null ? null : h('span', { className: 'bt-mw-step-ms' }, msLabel(step.ms)))
}

export function MemberWatchDialog({ target, paneLeft, roster, actions }) {
  const roomId = target?.roomId
  const botId = target?.botId
  const [trace, setTrace] = useState(null)
  const [leaving, setLeaving] = useState(false)
  const [stopping, setStopping] = useState(false)
  const log = useRef(null)
  const atEnd = useRef(true)
  const steps = trace?.steps ?? EMPTY_STEPS
  const working = trace?.working === true
  // Follow the newest step while the work runs, unless the user scrolled back to read.
  useLayoutEffect(() => {
    if (atEnd.current && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [steps, trace?.working])
  const close = () => {
    if (leaving) return
    setLeaving(true)
    setTimeout(() => (actions.closeMemberWatch ?? actions.closeOverlay)?.(), SHEET_EXIT_MS)
  }
  const stopWork = () => {
    if (stopping || working === false || typeof actions.stopMemberWork !== 'function') return
    setStopping(true)
    void Promise.resolve()
      .then(() => actions.stopMemberWork(roomId, botId))
      .catch(error => actions.reportError?.(error, 'stop'))
      .finally(() => setStopping(false))
  }
  useEscape(close)
  useEffect(() => {
    // A host without the endpoint (an older one) leaves the pane saying there is nothing
    // to show rather than polling it forever.
    if (roomId === undefined || botId === undefined || typeof actions.memberTrace !== 'function') return undefined
    let stop = false
    let timer
    let seen = null
    atEnd.current = true
    setTrace(null)
    const load = async () => {
      let result = null
      try { result = await actions.memberTrace(roomId, botId) } catch { result = null }
      if (stop) return
      // Poll again even while the host is unreachable: a member that comes back to work
      // should show up without the user reopening the pane.
      const key = JSON.stringify(result ?? null)
      if (key !== seen) { seen = key; setTrace(result ?? null) }
      const delay = document.hidden ? POLL_HIDDEN_MS : result?.working === true ? POLL_MS : POLL_IDLE_MS
      timer = setTimeout(load, delay)
    }
    void load()
    return () => { stop = true; clearTimeout(timer) }
  }, [roomId, botId])
  const bot = roster.byId?.[botId]
  const name = trace?.name ?? bot?.name ?? ''
  const roomName = trace?.roomName
  return h('div', { className: 'bt-pane bt-member-watch', style: { left: paneLeft }, 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-dialog', role: 'dialog', 'aria-label': t('{name} at work', { name }) },
      h('div', { className: 'bt-head' },
        h('span', { className: 'bt-pill', style: { cursor: 'default' } },
          bot === undefined ? null : h(BotMark, { bot, size: 22, state: working ? stateOf(steps.at(-1) ?? {}) : undefined }),
          h('span', { className: 'bt-mw-watch-name', style: bot === undefined ? undefined : { color: inkText(colorOf(bot)) } }, name),
          // Nothing is claimed before the first answer arrives.
          trace === null ? null : h('span', { className: 'bt-tag' }, working ? t('Working') : t('Finished'))),
        roomName === undefined ? null : h('span', { className: 'bt-mw-watch-room' }, t('in {name}', { name: roomName })),
        working && typeof trace?.since === 'number' ? h(Elapsed, { at: trace.since, className: 'bt-mw-time' }) : null),
      h('div', { ref: log, className: 'bt-dialog-log', role: 'log', 'aria-label': t('Steps of the work'), onScroll: (event) => {
        const node = event.currentTarget
        atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 2
      } },
      trace === null ? h('div', { className: 'bt-hint' }, t('Loading…'))
        : steps.length === 0 ? h('div', { className: 'bt-hint' }, t('Nothing to show yet'))
          : h(Fragment, null,
            trace.cut === true ? h('div', { className: 'bt-hint' }, t('Earliest steps are left out')) : null,
            steps.map(step => h(Step, { key: step.id, step })))),
      h('div', { className: 'bt-dialog-foot' },
        working && typeof actions.stopMemberWork === 'function'
          ? h('button', {
            type: 'button', className: 'bt-member-stop', disabled: stopping,
            'aria-label': `${t('Stop')} · ${name}`, onClick: stopWork,
          }, stopping ? t('Stopping…') : t('Stop'))
          : null,
        h('button', { type: 'button', className: 'bt-soft', onClick: close }, t('Close')))),
  )
}
