import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TextIcon } from './icons.js'
import { highlightMessage } from './message-jump.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { t } from './i18n.js'

const MAX_MENU_HEIGHT = 380
const MENU_WIDTH = 320
const SCAN_BATCH_SIZE = 120
const SCAN_BUDGET_MS = 5
const PARTIAL_PUBLISH_INTERVAL_MS = 100
const ROW_OVERSCAN = 5
const MESSAGE_SELECTOR = '[data-bt-message-session]'

function textOf(node) {
  if (!node) return ''
  return String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
}

function messageTextOf(row) {
  let text = ''
  for (const bubble of row.querySelectorAll?.('.bt-ububble, .bt-bubble') ?? []) {
    const part = textOf(bubble)
    if (part) text = text ? `${text} ${part}` : part
  }
  return text || textOf(row)
}

function entryOf(row, allowed, occurrences) {
  const sessionId = row.getAttribute?.('data-bt-message-session')
  const role = row.getAttribute?.('data-bt-message-role')
  if (typeof sessionId !== 'string' || sessionId === '' || (allowed && !allowed.has(sessionId))) return null
  if (role !== 'prompt' && role !== 'response') return null
  const text = messageTextOf(row)
  if (text === '') return null
  const turn = row.getAttribute?.('data-bt-message-turn') ?? ''
  const messageId = row.getAttribute?.('data-bt-message-id') || row.getAttribute?.('data-bt-message-ids') || ''
  const base = `${sessionId}:${role}:${messageId || turn || 'message'}`
  const occurrence = occurrences.get(base) ?? 0
  occurrences.set(base, occurrence + 1)
  return { key: `${base}:${occurrence}`, row, sessionId, role, turn, text }
}

// The transcript anchors are assigned to their owning chat part. Keep the list local
// to the open chat and retain DOM order (oldest to newest), including mounted earlier parts.
// Paging older, not-yet-mounted history stays explicit; opening this navigator does no I/O.
export function messageEntriesOf(root, sessionIds) {
  const rows = root?.querySelectorAll?.(MESSAGE_SELECTOR) ?? []
  const allowed = Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds) : null
  const occurrences = new Map()
  const entries = []
  for (const row of rows) {
    const entry = entryOf(row, allowed, occurrences)
    if (entry) entries.push(entry)
  }
  return entries
}

function currentMessageIndexLinear(entries, line) {
  let previous = -1
  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index]?.row
    if (!row?.getBoundingClientRect || row.isConnected === false) continue
    const rect = row.getBoundingClientRect()
    if (rect.top <= line) {
      previous = index
      if (rect.bottom >= line) return index
    } else {
      return previous < 0 ? index : previous
    }
  }
  return previous < 0 ? 0 : previous
}

export function currentMessageIndex(entries, scroller) {
  if (!Array.isArray(entries) || entries.length === 0 || !scroller?.getBoundingClientRect) return -1
  const box = scroller.getBoundingClientRect()
  const line = box.top + Math.min(120, Math.max(24, box.height * 0.24))
  let low = 0
  let high = entries.length - 1
  let previous = -1
  while (low <= high) {
    const index = Math.floor((low + high) / 2)
    const row = entries[index]?.row
    if (!row?.getBoundingClientRect || row.isConnected === false) return currentMessageIndexLinear(entries, line)
    const rect = row.getBoundingClientRect()
    if (rect.top <= line) {
      previous = index
      low = index + 1
    } else {
      high = index - 1
    }
  }
  return previous < 0 ? 0 : previous
}

export function virtualMessageWindow(count, scrollTop, viewportHeight, rowHeight, overscan = ROW_OVERSCAN) {
  const total = Number.isInteger(count) && count > 0 ? count : 0
  const height = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 32
  if (total === 0) return { start: 0, end: 0, top: 0, bottom: 0 }
  const viewport = Math.max(height, Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : height)
  const top = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
  const pad = Number.isInteger(overscan) && overscan > 0 ? overscan : 0
  const first = Math.min(total - 1, Math.floor(top / height))
  const visible = Math.max(1, Math.ceil(viewport / height))
  const start = Math.max(0, first - pad)
  const end = Math.min(total, first + visible + pad)
  return { start, end, top: start * height, bottom: (total - end) * height }
}

export function messageNavigatorPosition(rect, viewportWidth, viewportHeight) {
  const margin = 10
  const viewWidth = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1)
  const viewHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1)
  const width = Math.max(1, Math.min(MENU_WIDTH, viewWidth - margin * 2))
  const height = Math.min(MAX_MENU_HEIGHT + 10, Math.max(1, viewHeight * 0.58))
  const right = Number.isFinite(rect?.right) ? rect.right : viewWidth - margin
  const bottom = Number.isFinite(rect?.bottom) ? rect.bottom : margin
  const topEdge = Number.isFinite(rect?.top) ? rect.top : bottom
  const left = Math.max(margin, Math.min(viewWidth - width - margin, right - width))
  const below = bottom + 8
  const top = below + height <= viewHeight - margin
    ? below
    : Math.max(margin, topEdge - height - 8)
  return { top: Math.round(top), left: Math.round(left), width }
}

function sessionIdsFor(roster, sessionId) {
  const owner = roster?.byId?.[sessionId] ?? roster?.roomsById?.[sessionId]
  const parts = Array.isArray(owner?.parts) ? owner.parts : []
  const ownParts = Array.isArray(owner?.ownParts) ? owner.ownParts : []
  return [...new Set([sessionId, owner?.id, owner?.sessionId, ...parts, ...ownParts]
    .filter(id => typeof id === 'string' && id !== ''))]
}

function anchorOf(node) {
  const element = node?.nodeType === 1 ? node : node?.parentElement
  return element?.closest?.(MESSAGE_SELECTOR) ?? null
}

function subtreeHasAnchor(node) {
  if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return false
  return Boolean(node.matches?.(MESSAGE_SELECTOR) || node.querySelector?.(MESSAGE_SELECTOR))
}

export function MessageNavigator({ sessionId, roster }) {
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState([])
  const [current, setCurrent] = useState(-1)
  const [position, setPosition] = useState(null)
  const [scanning, setScanning] = useState(false)
  const [listScrollTop, setListScrollTop] = useState(0)
  const [listHeight, setListHeight] = useState(MAX_MENU_HEIGHT)
  const [rowHeight, setRowHeight] = useState(32)
  const [focusedIndex, setFocusedIndex] = useState(-1)
  const trigger = useRef(null)
  const panel = useRef(null)
  const list = useRef(null)
  const entriesRef = useRef(entries)
  const rowIndexRef = useRef(new Map())
  const initialFocusDone = useRef(false)
  const focusAfterRender = useRef(false)
  const sessions = sessionIdsFor(roster, sessionId)
  const sessionsKey = JSON.stringify(sessions)
  const label = t('Jump to a message')
  const activeFocusIndex = focusedIndex >= 0 && focusedIndex < entries.length
    ? focusedIndex
    : current >= 0 ? current : entries.length > 0 ? 0 : -1
  const windowed = virtualMessageWindow(entries.length, listScrollTop, listHeight, rowHeight)
  const visibleEntries = entries.slice(windowed.start, windowed.end)

  const rootOf = () => trigger.current?.closest?.('[data-bt-center]') ?? (typeof document === 'undefined' ? null : document)
  const scrollerOf = root => (root?.matches?.('[data-bt-scroll]') ? root : root?.querySelector?.('[data-bt-scroll]'))
  const place = () => {
    const node = trigger.current
    if (!node || typeof window === 'undefined') return
    const rect = node.getBoundingClientRect()
    const viewport = window.visualViewport
    setPosition(messageNavigatorPosition(
      rect,
      viewport?.width ?? window.innerWidth,
      viewport?.height ?? window.innerHeight,
    ))
  }
  const close = (restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus?.()
  }

  useEscape(() => close(true), open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const root = rootOf()
    const scroller = scrollerOf(root)
    if (!scroller) {
      const timer = window.setTimeout(() => {
        entriesRef.current = []
        rowIndexRef.current = new Map()
        setEntries([])
        setCurrent(-1)
        setScanning(false)
        place()
      }, 0)
      return () => window.clearTimeout(timer)
    }
    const requestFrame = callback => (typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(callback)
      : window.setTimeout(callback, 0))
    const cancelFrame = id => {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id)
      else window.clearTimeout(id)
    }
    let scanFrame = null
    let refreshFrame = null
    let currentFrame = null
    let scanGeneration = 0
    let scanningNow = false
    let refreshPending = false
    let startScan
    const scheduleRefresh = () => {
      if (scanningNow) {
        refreshPending = true
        return
      }
      if (refreshFrame !== null) return
      refreshFrame = requestFrame(() => {
        refreshFrame = null
        startScan(false)
      })
    }
    startScan = (publishPartial = false) => {
      scanGeneration += 1
      const generation = scanGeneration
      if (scanFrame !== null) cancelFrame(scanFrame)
      scanFrame = null
      const rows = scroller.querySelectorAll?.(MESSAGE_SELECTOR) ?? []
      const allowed = sessions.length > 0 ? new Set(sessions) : null
      const occurrences = new Map()
      const built = []
      const nextRowIndex = new Map()
      let cursor = 0
      let lastPartialAt = globalThis.performance?.now?.() ?? Date.now()
      scanningNow = true
      setScanning(true)
      if (publishPartial) {
        entriesRef.current = []
        rowIndexRef.current = nextRowIndex
        setEntries([])
        setCurrent(-1)
        setFocusedIndex(-1)
        setListScrollTop(0)
      }
      const process = () => {
        if (generation !== scanGeneration) return
        const startedAt = globalThis.performance?.now?.() ?? Date.now()
        let processed = 0
        while (cursor < rows.length && processed < SCAN_BATCH_SIZE) {
          if (processed > 0 && (globalThis.performance?.now?.() ?? Date.now()) - startedAt >= SCAN_BUDGET_MS) break
          const row = rows[cursor]
          cursor += 1
          processed += 1
          const entry = entryOf(row, allowed, occurrences)
          if (!entry) continue
          const index = built.length
          built.push(entry)
          nextRowIndex.set(entry.row, index)
        }
        const now = globalThis.performance?.now?.() ?? Date.now()
        if (publishPartial && built.length > entriesRef.current.length
          && (now - lastPartialAt >= PARTIAL_PUBLISH_INTERVAL_MS || cursor >= rows.length)) {
          const snapshot = built.slice()
          entriesRef.current = snapshot
          rowIndexRef.current = nextRowIndex
          setEntries(snapshot)
          lastPartialAt = now
        }
        if (cursor < rows.length) {
          scanFrame = requestFrame(process)
          return
        }
        const snapshot = built.slice()
        entriesRef.current = snapshot
        rowIndexRef.current = nextRowIndex
        setEntries(snapshot)
        const nextCurrent = currentMessageIndex(snapshot, scroller)
        setCurrent(nextCurrent)
        setFocusedIndex(previous => previous >= 0 && previous < snapshot.length
          ? previous
          : nextCurrent >= 0 ? nextCurrent : snapshot.length > 0 ? 0 : -1)
        scanFrame = null
        scanningNow = false
        setScanning(false)
        if (refreshPending) {
          refreshPending = false
          scheduleRefresh()
        }
      }
      process()
    }
    const updateEntryText = row => {
      if (scanningNow) refreshPending = true
      const index = rowIndexRef.current.get(row)
      const previous = Number.isInteger(index) ? entriesRef.current[index] : null
      if (!previous) {
        scheduleRefresh()
        return
      }
      const text = messageTextOf(row)
      if (text === '') {
        scheduleRefresh()
        return
      }
      if (text === previous.text) return
      const next = entriesRef.current.slice()
      next[index] = { ...previous, text }
      entriesRef.current = next
      setEntries(next)
    }
    const onMutations = records => {
      let shouldScan = false
      const changedRows = new Set()
      for (const record of records) {
        if (record.type === 'attributes') {
          shouldScan = true
          break
        }
        if (record.type === 'childList'
          && [...record.addedNodes, ...record.removedNodes].some(subtreeHasAnchor)) {
          shouldScan = true
          break
        }
        const anchor = anchorOf(record.target)
        if (anchor) changedRows.add(anchor)
      }
      if (shouldScan) scheduleRefresh()
      else for (const row of changedRows) updateEntryText(row)
    }
    const scheduleCurrent = () => {
      if (currentFrame !== null) return
      currentFrame = requestFrame(() => {
        currentFrame = null
        setCurrent(currentMessageIndex(entriesRef.current, scroller))
      })
    }
    const updatePlace = () => place()
    const onOutside = event => {
      if (trigger.current?.contains?.(event.target) || panel.current?.contains?.(event.target)) return
      close()
    }
    startScan(true)
    updatePlace()
    scroller.addEventListener('scroll', scheduleCurrent, { passive: true })
    window.addEventListener('resize', updatePlace)
    window.visualViewport?.addEventListener('resize', updatePlace)
    document.addEventListener('scroll', updatePlace, true)
    window.addEventListener('pointerdown', onOutside, true)
    let observer
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutations)
      observer.observe(scroller, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['data-bt-message-session', 'data-bt-message-turn', 'data-bt-message-role', 'data-bt-message-id', 'data-bt-message-ids'],
      })
    }
    return () => {
      scanGeneration += 1
      if (scanFrame !== null) cancelFrame(scanFrame)
      if (refreshFrame !== null) cancelFrame(refreshFrame)
      if (currentFrame !== null) cancelFrame(currentFrame)
      scroller.removeEventListener('scroll', scheduleCurrent)
      window.removeEventListener('resize', updatePlace)
      window.visualViewport?.removeEventListener('resize', updatePlace)
      document.removeEventListener('scroll', updatePlace, true)
      window.removeEventListener('pointerdown', onOutside, true)
      observer?.disconnect()
    }
  }, [open, sessionId, sessionsKey])

  useLayoutEffect(() => {
    if (!open) return
    const listNode = list.current
    if (!listNode) {
      if (!scanning && entries.length === 0 && !initialFocusDone.current) {
        panel.current?.focus?.({ preventScroll: true })
        initialFocusDone.current = true
      }
      return
    }
    const measuredHeight = listNode.clientHeight
    if (measuredHeight > 0 && measuredHeight !== listHeight) setListHeight(measuredHeight)
    const firstRow = listNode.querySelector?.('.bt-message-nav-row')
    const measuredRowHeight = firstRow?.getBoundingClientRect?.().height ?? 0
    if (measuredRowHeight > 0 && measuredRowHeight !== rowHeight) setRowHeight(measuredRowHeight)
    if (scanning || entries.length === 0 || (initialFocusDone.current && !focusAfterRender.current)) return
    const targetIndex = activeFocusIndex >= 0 ? activeFocusIndex : 0
    const targetTop = targetIndex * (measuredRowHeight || rowHeight)
    const targetBottom = targetTop + (measuredRowHeight || rowHeight)
    const needsScroll = targetTop < listNode.scrollTop || targetBottom > listNode.scrollTop + listNode.clientHeight
    if (needsScroll) {
      listNode.scrollTop = Math.max(0, Math.min(targetTop, listNode.scrollHeight - listNode.clientHeight))
      setListScrollTop(listNode.scrollTop)
    }
    const targetRow = listNode.querySelector?.(`[data-message-index="${targetIndex}"]`)
    if (targetRow && (!initialFocusDone.current || focusAfterRender.current)) {
      targetRow.focus?.({ preventScroll: true })
      initialFocusDone.current = true
      focusAfterRender.current = false
    }
  }, [open, scanning, entries.length, current, focusedIndex, activeFocusIndex, listHeight, listScrollTop, rowHeight, position])

  const focusEntryAt = index => {
    const entry = entries[index]
    if (!entry) return
    setFocusedIndex(index)
    focusAfterRender.current = true
    const node = list.current
    if (!node) return
    const top = index * rowHeight
    const bottom = top + rowHeight
    let nextTop = node.scrollTop
    if (top < nextTop) nextTop = top
    else if (bottom > nextTop + node.clientHeight) nextTop = bottom - node.clientHeight
    if (nextTop !== node.scrollTop) node.scrollTop = nextTop
    setListScrollTop(node.scrollTop)
    const row = node.querySelector?.(`[data-message-index="${index}"]`)
    if (row) {
      row.focus?.({ preventScroll: true })
      focusAfterRender.current = false
    }
  }

  const moveFocus = event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || entries.length === 0) return
    event.preventDefault()
    const at = activeFocusIndex >= 0 ? activeFocusIndex : 0
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? entries.length - 1
        : event.key === 'ArrowDown' ? Math.min(entries.length - 1, at + 1)
          : Math.max(0, at - 1)
    focusEntryAt(next)
  }

  const jump = entry => {
    close(true)
    if (entry?.row?.isConnected !== false) highlightMessage(entry.row, undefined, { block: 'start' })
  }

  return h(Fragment, null,
    h('button', {
      ref: trigger, type: 'button', className: 'bt-icon-btn bt-head-search bt-message-nav-trigger',
      'aria-label': label, title: label, 'aria-haspopup': 'dialog', 'aria-expanded': open,
      onClick: () => {
        if (open) close()
        else {
          initialFocusDone.current = false
          focusAfterRender.current = false
          entriesRef.current = []
          rowIndexRef.current = new Map()
          setEntries([])
          setCurrent(-1)
          setFocusedIndex(-1)
          setListScrollTop(0)
          setScanning(true)
          place()
          setOpen(true)
        }
      },
    }, h(TextIcon)),
    open && typeof document !== 'undefined' ? createPortal(h('div', {
      ref: panel, className: 'bt-menu bt-message-nav', role: 'dialog', tabIndex: -1,
      'aria-label': label, 'aria-busy': scanning || undefined,
      style: position ?? undefined, onKeyDown: moveFocus,
    },
    entries.length === 0
      ? h('div', { className: 'bt-message-nav-empty', role: 'status' }, scanning ? t('Loading…') : t('No messages are currently loaded.'))
      : h('div', {
        ref: list, className: 'bt-message-nav-list', role: 'list', 'aria-label': label,
        onPointerDown: () => { initialFocusDone.current = true },
        onWheel: () => { initialFocusDone.current = true },
        onScroll: event => {
          const node = event.currentTarget
          const scrollTop = node.scrollTop
          setListScrollTop(scrollTop)
          const nextWindow = virtualMessageWindow(entries.length, scrollTop, listHeight, rowHeight)
          if (focusedIndex >= 0 && (focusedIndex < nextWindow.start || focusedIndex >= nextWindow.end)
            && node.contains(node.ownerDocument?.activeElement)) {
            const nextIndex = Math.min(entries.length - 1, Math.max(nextWindow.start, Math.floor((scrollTop + listHeight / 2) / rowHeight)))
            setFocusedIndex(nextIndex)
            focusAfterRender.current = true
          }
          initialFocusDone.current = true
        },
      },
      windowed.top > 0 ? h('div', { className: 'bt-message-nav-spacer', 'aria-hidden': true, style: { height: `${windowed.top}px` } }) : null,
      visibleEntries.map((entry, localIndex) => {
        const index = windowed.start + localIndex
        return h('div', {
          key: entry.key, className: 'bt-message-nav-item', role: 'listitem',
          'aria-posinset': index + 1, 'aria-setsize': entries.length,
        }, h('button', {
          type: 'button', className: 'bt-message-nav-row', 'data-message-index': index,
          tabIndex: index === activeFocusIndex ? 0 : -1,
          'aria-current': index === current ? 'location' : undefined,
          'aria-label': entry.text, title: entry.text,
          onFocus: () => setFocusedIndex(index),
          onClick: () => jump(entry),
        },
        h('span', { className: 'bt-message-nav-text' }, entry.text),
        h('span', { className: 'bt-message-nav-mark', 'aria-hidden': true })))
      }),
      windowed.bottom > 0 ? h('div', { className: 'bt-message-nav-spacer', 'aria-hidden': true, style: { height: `${windowed.bottom}px` } }) : null)), document.body) : null)
}
