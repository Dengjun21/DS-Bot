import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { highlightMessage } from './message-jump.js'
import { frameLayout, FALLBACK_SIDEBAR_WIDTH } from './frame-layout.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { SearchIcon } from './icons.js'
import { t } from './i18n.js'

const MAX_VISIBLE_MESSAGES = 9
const DEFAULT_ROW_HEIGHT = 36
const MAX_MENU_HEIGHT = MAX_VISIBLE_MESSAGES * DEFAULT_ROW_HEIGHT
const MENU_WIDTH = 320
const RAIL_WIDTH = 20
const RAIL_GAP = 8
const SCAN_BATCH_SIZE = 120
const SCAN_BUDGET_MS = 5
const PARTIAL_PUBLISH_INTERVAL_MS = 100
const ROW_OVERSCAN = 5
const MESSAGE_SELECTOR = '[data-bt-message-session]'
const SCROLLER_SELECTOR = '[data-bt-scroll]'
const EMPTY_ROSTER = { roomsById: {} }
const EMPTY_SESSIONS = { byId: {} }
const EMPTY_UI = { details: null, view: 'details', panelYield: false, leftDrawer: false }
const useEmptyRoster = selector => selector(EMPTY_ROSTER)
const useEmptySessions = selector => selector(EMPTY_SESSIONS)
const useEmptyUi = selector => selector(EMPTY_UI)
const useNavigatorDefaultFrame = selector => selector({
  viewport: typeof window === 'undefined' ? 0 : window.innerWidth,
  sidebarWidth: FALLBACK_SIDEBAR_WIDTH,
})
const useNavigatorDefaultSidebarPref = selector => selector('open')

function mainViewSessionId(sessions) {
  return Object.values(sessions?.byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null
}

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
  // Keep the unfiltered rail focused on the user's own prompts; group search can still surface replies.
  if (role !== 'prompt') return null
  const text = messageTextOf(row)
  if (text === '') return null
  const turn = row.getAttribute?.('data-bt-message-turn') ?? ''
  const messageId = row.getAttribute?.('data-bt-message-id') || row.getAttribute?.('data-bt-message-ids') || ''
  const base = `${sessionId}:${role}:${messageId || turn || 'message'}`
  const occurrence = occurrences.get(base) ?? 0
  occurrences.set(base, occurrence + 1)
  return { key: `${base}:${occurrence}`, row, sessionId, role, turn, text }
}

// The rail indexes mounted messages, including mounted earlier parts. It deliberately
// does not page older history or perform network I/O when the conversation is opened.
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
  const height = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : DEFAULT_ROW_HEIGHT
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

export function messageNavigatorPosition(rect, viewportWidth, viewportHeight, itemCount = Infinity, itemHeight = DEFAULT_ROW_HEIGHT, hasSearch = false) {
  const viewWidth = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1)
  const viewHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1)
  const marginX = Math.min(10, Math.max(0, (viewWidth - 1) / 2))
  const marginY = Math.min(10, Math.max(0, (viewHeight - 1) / 2))
  const width = Math.max(1, Math.min(MENU_WIDTH, viewWidth - marginX * 2))
  const count = Number.isFinite(itemCount) ? Math.max(0, Math.floor(itemCount)) : Infinity
  const heightPerItem = Number.isFinite(itemHeight) && itemHeight > 0 ? itemHeight : DEFAULT_ROW_HEIGHT
  const maxListHeight = MAX_VISIBLE_MESSAGES * heightPerItem
  const listHeight = Math.min(maxListHeight, Number.isFinite(count) ? count * heightPerItem : maxListHeight)
  const searchHeight = hasSearch ? heightPerItem : 0
  const contentHeight = searchHeight + Math.max(hasSearch ? 0 : heightPerItem, listHeight)
  const panelHeight = contentHeight + 10
  const maxPanelHeight = Math.min(maxListHeight + searchHeight + 10, viewHeight * 0.58, Math.max(1, viewHeight - marginY * 2))
  const height = Math.min(panelHeight, maxPanelHeight)
  const topEdge = Number.isFinite(rect?.top) ? rect.top : 0
  const bottomEdge = Number.isFinite(rect?.bottom) ? rect.bottom : viewHeight
  const center = (topEdge + bottomEdge) / 2
  const minTop = Math.min(marginY, Math.max(0, viewHeight - height))
  const maxTop = Math.max(minTop, viewHeight - height - marginY)
  const top = Math.max(minTop, Math.min(maxTop, center - height / 2))
  const rightEdge = Number.isFinite(rect?.right) ? rect.right : viewWidth - marginX
  const maxRight = Math.max(marginX, viewWidth - width - marginX)
  const right = Math.max(marginX, Math.min(maxRight, viewWidth - rightEdge + RAIL_GAP))
  return { top: Math.round(top), right: Math.round(right), width }
}

function visibleRect(element) {
  const rect = element?.getBoundingClientRect?.()
  if (!rect) return null
  const width = Number.isFinite(rect.width) ? rect.width : rect.right - rect.left
  const height = Number.isFinite(rect.height) ? rect.height : rect.bottom - rect.top
  const area = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? width * height : 0
  return { rect, width, height, area }
}

export function activeMessageScroller(root = typeof document === 'undefined' ? null : document) {
  if (!root?.querySelectorAll) return null
  const chooseVisible = nodes => nodes.filter(node => {
    const measurement = visibleRect(node)
    const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node)
    const hidden = node.closest?.('[hidden], [aria-hidden="true"]')
    return !hidden && (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
      && (!measurement || measurement.area > 0)
  }).reduce((best, node) => !best || (visibleRect(node)?.area ?? 0) > (visibleRect(best)?.area ?? 0) ? node : best, null)
  const centers = [...(root.matches?.('[data-bt-center]') ? [root] : []), ...root.querySelectorAll('[data-bt-center]')]
  const center = centers.length > 0 ? chooseVisible(centers) : null
  if (centers.length > 0 && !center) return null
  const scope = center ?? root
  const candidates = [...(scope.matches?.(SCROLLER_SELECTOR) ? [scope] : []), ...scope.querySelectorAll(SCROLLER_SELECTOR)]
    .filter((node, index, all) => all.indexOf(node) === index)
  const withMessages = candidates.filter(node => node.matches?.(MESSAGE_SELECTOR) || node.querySelector?.(MESSAGE_SELECTOR))
  // Empty active chats still need the group-search action. Restrict this fallback
  // to a visible conversation center so unrelated shell scrollers never get a rail.
  const choices = withMessages.length > 0 ? withMessages : center ? candidates : []
  return choices.length > 0 ? chooseVisible(choices) : null
}

function subtreeHasAnchor(node) {
  if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return false
  return Boolean(node.matches?.(MESSAGE_SELECTOR) || node.querySelector?.(MESSAGE_SELECTOR))
}

function subtreeHasScroller(node) {
  if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return false
  return Boolean(node.matches?.(SCROLLER_SELECTOR) || node.querySelector?.(SCROLLER_SELECTOR))
}

function anchorOf(node) {
  const element = node?.nodeType === 1 ? node : node?.parentElement
  return element?.closest?.(MESSAGE_SELECTOR) ?? null
}

export function MessageNavigator({ useRoster, useSessions, useUi, useFrame, useSidebarPref, actions } = {}) {
  const roomsById = (useRoster ?? useEmptyRoster)(value => value?.roomsById ?? EMPTY_ROSTER.roomsById)
  const activeSessionId = (useSessions ?? useEmptySessions)(mainViewSessionId)
  const ui = (useUi ?? useEmptyUi)(value => value)
  const frameSnap = (useFrame ?? useNavigatorDefaultFrame)(value => value)
  const sidebarPref = (useSidebarPref ?? useNavigatorDefaultSidebarPref)(value => value)
  const panelView = ui?.view ?? 'details'
  const panelLayout = ui?.details ? frameLayout({
    viewport: frameSnap?.viewport ?? 0,
    sidebarWidth: frameSnap?.sidebarWidth ?? FALLBACK_SIDEBAR_WIDTH,
    pref: sidebarPref ?? 'open',
    drawer: ui?.leftDrawer === true,
    panel: { view: panelView, yielded: ui?.panelYield === true },
  }) : null
  const workingPanelOpen = panelView === 'workspace'
    && (panelLayout?.panel === 'shown' || panelLayout?.panel === 'overlay')
  const [scroller, setScroller] = useState(null)
  const [entries, setEntries] = useState([])
  const [current, setCurrent] = useState(-1)
  const [position, setPosition] = useState(null)
  const [expanded, setExpanded] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [listScrollTop, setListScrollTop] = useState(0)
  const [listHeight, setListHeight] = useState(MAX_MENU_HEIGHT)
  const [rowHeight, setRowHeight] = useState(36)
  const [focusedIndex, setFocusedIndex] = useState(-1)
  const panel = useRef(null)
  const list = useRef(null)
  const scrollerRef = useRef(null)
  const entriesRef = useRef([])
  const rowIndexRef = useRef(new Map())
  const initialPositioned = useRef(false)
  const listInteracted = useRef(false)
  const programmaticScrollTop = useRef(null)
  const focusAfterRender = useRef(false)
  const label = t('Jump to a message')
  const activeFocusIndex = focusedIndex >= 0 && focusedIndex < entries.length
    ? focusedIndex
    : current >= 0 ? current : entries.length > 0 ? 0 : -1
  const windowed = virtualMessageWindow(entries.length, listScrollTop, listHeight, rowHeight)
  const visibleEntries = entries.slice(windowed.start, windowed.end)
  const currentEntry = (current >= 0 ? entries[current] : null) ?? entries[0]
  const room = roomsById[activeSessionId] ?? roomsById[currentEntry?.sessionId]
  const searchLabel = t('Search this group')
  const hasGroupSearch = room !== undefined && typeof actions?.openGroupSearch === 'function'
  const showGroupSearch = hasGroupSearch && !workingPanelOpen

  useEscape(() => setExpanded(false), expanded, { priority: ESCAPE_PRIORITY.MENU })

  // The frame-wide overlay owns one rail, regardless of how many per-Session headers
  // the host renders. Rebind when the visible conversation scroller is added or replaced.
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined
    const requestFrame = callback => (typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(callback)
      : window.setTimeout(callback, 0))
    const cancelFrame = id => {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id)
      else window.clearTimeout(id)
    }
    let frame = null
    const syncScroller = () => {
      frame = null
      const next = activeMessageScroller(document)
      scrollerRef.current = next
      setScroller(previous => previous === next ? previous : next)
    }
    const scheduleSync = () => {
      if (frame !== null) return
      frame = requestFrame(syncScroller)
    }
    syncScroller()
    let observer
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(records => {
        const changed = records.some(record => {
          if (record.type !== 'attributes') return [...record.addedNodes, ...record.removedNodes].some(subtreeHasScroller)
          if (record.attributeName !== 'class') return true
          const target = record.target
          const active = scrollerRef.current
          return target === active || Boolean(active && target.contains?.(active))
            || target.matches?.('[data-bt-center], [data-bt-scroll]') || target.querySelector?.(SCROLLER_SELECTOR)
        })
        if (changed) scheduleSync()
      })
      observer.observe(document.body, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['data-bt-scroll', 'data-bt-center', 'hidden', 'aria-hidden', 'class'],
      })
    }
    window.addEventListener('resize', scheduleSync)
    window.visualViewport?.addEventListener('resize', scheduleSync)
    return () => {
      if (frame !== null) cancelFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleSync)
      window.visualViewport?.removeEventListener('resize', scheduleSync)
    }
  }, [])

  useEffect(() => {
    if (!scroller || typeof document === 'undefined') return undefined
    const requestFrame = callback => (typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(callback)
      : window.setTimeout(callback, 0))
    const cancelFrame = id => {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id)
      else window.clearTimeout(id)
    }
    const root = scroller
    let scanFrame = null
    let refreshFrame = null
    let currentFrame = null
    let scanGeneration = 0
    let scanningNow = false
    let refreshPending = false
    let startScan
    entriesRef.current = []
    rowIndexRef.current = new Map()
    initialPositioned.current = false
    listInteracted.current = false
    setEntries([])
    setCurrent(-1)
    setFocusedIndex(-1)
    setListScrollTop(0)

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
      const rows = root.querySelectorAll?.(MESSAGE_SELECTOR) ?? []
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
        initialPositioned.current = false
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
          const entry = entryOf(row, null, occurrences)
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
        const nextCurrent = currentMessageIndex(snapshot, root)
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
        setCurrent(currentMessageIndex(entriesRef.current, root))
      })
    }
    startScan(true)
    root.addEventListener('scroll', scheduleCurrent, { passive: true })
    let observer
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutations)
      observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['data-bt-message-session', 'data-bt-message-turn', 'data-bt-message-role', 'data-bt-message-id', 'data-bt-message-ids'],
      })
    }
    return () => {
      scanGeneration += 1
      if (scanFrame !== null) cancelFrame(scanFrame)
      if (refreshFrame !== null) cancelFrame(refreshFrame)
      if (currentFrame !== null) cancelFrame(currentFrame)
      root.removeEventListener('scroll', scheduleCurrent)
      observer?.disconnect()
    }
  }, [scroller])

  useEffect(() => {
    if (!scroller || typeof window === 'undefined') return undefined
    const update = event => {
      const target = event?.target
      if (target === scroller) return
      if (target && target !== window && target !== document && target !== document.documentElement && target !== document.body
        && !target.contains?.(scroller)) return
      const viewport = window.visualViewport
      setPosition(messageNavigatorPosition(
        scroller.getBoundingClientRect(),
        viewport?.width ?? window.innerWidth,
        viewport?.height ?? window.innerHeight,
        entries.length,
        rowHeight,
        showGroupSearch,
      ))
    }
    update()
    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    document.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      document.removeEventListener('scroll', update, true)
    }
  }, [scroller, entries.length, rowHeight, showGroupSearch])

  useLayoutEffect(() => {
    if (!scroller || entries.length === 0) return
    const listNode = list.current
    if (!listNode) return
    const measuredHeight = listNode.clientHeight
    if (measuredHeight > 0 && measuredHeight !== listHeight) setListHeight(measuredHeight)
    const firstRow = listNode.querySelector?.('.bt-message-nav-row')
    const measuredRowHeight = firstRow?.getBoundingClientRect?.().height ?? 0
    if (measuredRowHeight > 0 && measuredRowHeight !== rowHeight) setRowHeight(measuredRowHeight)
    if (scanning) return
    if (!initialPositioned.current) {
      const height = measuredHeight || listHeight
      const itemHeight = measuredRowHeight || rowHeight
      const visible = Math.max(1, Math.ceil(height / itemHeight))
      const targetIndex = activeFocusIndex >= 0 ? activeFocusIndex : 0
      const start = Math.max(0, targetIndex - Math.floor(visible / 2))
      const targetTop = start * itemHeight
      if (targetTop !== listNode.scrollTop) {
        listNode.scrollTop = targetTop
        programmaticScrollTop.current = listNode.scrollTop
        setListScrollTop(listNode.scrollTop)
      }
      initialPositioned.current = true
    }
    if (!listInteracted.current && current >= 0) {
      const visibleWindow = virtualMessageWindow(entries.length, listNode.scrollTop, measuredHeight || listHeight, measuredRowHeight || rowHeight)
      if (current < visibleWindow.start || current >= visibleWindow.end) {
        const height = measuredHeight || listHeight
        const itemHeight = measuredRowHeight || rowHeight
        const visible = Math.max(1, Math.ceil(height / itemHeight))
        const start = Math.max(0, current - Math.floor(visible / 2))
        const targetTop = start * itemHeight
        if (targetTop !== listNode.scrollTop) {
          listNode.scrollTop = targetTop
          programmaticScrollTop.current = listNode.scrollTop
          setListScrollTop(listNode.scrollTop)
        }
        setFocusedIndex(current)
      }
    }
    if (!focusAfterRender.current) return
    const targetRow = listNode.querySelector?.(`[data-message-index="${focusedIndex}"]`)
    if (targetRow) {
      targetRow.focus?.({ preventScroll: true })
      focusAfterRender.current = false
    }
  }, [scroller, scanning, entries.length, current, focusedIndex, activeFocusIndex, listHeight, listScrollTop, rowHeight])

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
    if (nextTop !== node.scrollTop) {
      node.scrollTop = nextTop
      programmaticScrollTop.current = node.scrollTop
    }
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
    if (entry?.row?.isConnected !== false) highlightMessage(entry.row, undefined, { block: 'start' })
    listInteracted.current = false
    setExpanded(false)
  }

  // Keep transcript navigation available in the workspace, but remove its
  // group-search action while the workspace panel is actually visible.
  if (!scroller || !position || (!showGroupSearch && entries.length === 0) || typeof document === 'undefined') return null
  const listMaxHeight = MAX_VISIBLE_MESSAGES * rowHeight
  const viewportOverhead = (showGroupSearch ? rowHeight : 0) + 10
  return createPortal(h('div', {
    ref: panel, className: 'bt-message-nav-rail', role: 'region',
    'aria-label': label, 'aria-busy': scanning || undefined,
    'data-expanded': expanded ? 'true' : undefined,
    'data-search': showGroupSearch ? 'true' : undefined,
    style: {
      ...position,
      position: 'fixed',
      left: 'auto',
      width: expanded ? position.width : `var(--bt-message-nav-collapsed-width, ${RAIL_WIDTH}px)`,
      maxWidth: 'calc(100vw - 20px)',
      boxSizing: 'border-box',
      overflow: 'hidden',
    },
    onMouseEnter: () => setExpanded(true),
    onMouseLeave: () => {
      if (!panel.current?.contains?.(panel.current.ownerDocument?.activeElement)) setExpanded(false)
    },
    onFocus: () => { listInteracted.current = true; setExpanded(true) },
    onBlur: event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false)
    },
    onKeyDown: moveFocus,
  },
  showGroupSearch ? h('button', {
    type: 'button', className: 'bt-message-nav-search',
    'aria-label': searchLabel, title: searchLabel, 'aria-haspopup': 'dialog',
    onClick: () => actions.openGroupSearch(room.id),
  }, h(SearchIcon), h('span', { className: 'bt-message-nav-search-label' }, searchLabel)) : null,
  h('div', {
    ref: list, className: 'bt-message-nav-list', role: 'list', 'aria-label': label,
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
      boxSizing: 'border-box',
      width: '100%',
      maxWidth: '100%',
      height: `${Math.min(entries.length, MAX_VISIBLE_MESSAGES) * rowHeight}px`,
      maxHeight: `min(${listMaxHeight}px, calc(58dvh - ${viewportOverhead}px))`,
      overflowY: 'auto',
      overflowX: 'hidden',
    },
    onPointerDown: () => { initialPositioned.current = true },
    onWheel: () => { initialPositioned.current = true },
    onScroll: event => {
      const node = event.currentTarget
      const scrollTop = node.scrollTop
      if (programmaticScrollTop.current === scrollTop) programmaticScrollTop.current = null
      else {
        programmaticScrollTop.current = null
        listInteracted.current = true
      }
      setListScrollTop(scrollTop)
      initialPositioned.current = true
      const nextWindow = virtualMessageWindow(entries.length, scrollTop, listHeight, rowHeight)
      if (focusedIndex >= 0 && (focusedIndex < nextWindow.start || focusedIndex >= nextWindow.end)
        && node.contains(node.ownerDocument?.activeElement)) {
        const nextIndex = Math.min(entries.length - 1, Math.max(nextWindow.start, Math.floor((scrollTop + listHeight / 2) / rowHeight)))
        setFocusedIndex(nextIndex)
        focusAfterRender.current = true
      }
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
      'aria-label': entry.text,
      onFocus: () => setFocusedIndex(index),
      onClick: () => jump(entry),
    },
    h('span', { className: 'bt-message-nav-text' }, entry.text),
    h('span', { className: 'bt-message-nav-mark', 'aria-hidden': true })))
  }),
  windowed.bottom > 0 ? h('div', { className: 'bt-message-nav-spacer', 'aria-hidden': true, style: { height: `${windowed.bottom}px` } }) : null)), document.body)
}

export function installMessageNavigator(slots, inject) {
  return slots.inject('shell.overlay', () => slots.register(
    { name: 'shell.overlay', id: 'message-navigator', order: 45, ...(inject ? { inject } : {}) },
    MessageNavigator,
  ))
}
