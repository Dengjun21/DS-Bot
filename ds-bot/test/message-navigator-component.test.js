import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import * as React from 'react'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true })
const oldGlobals = new Map(['window', 'document', 'MutationObserver', 'IS_REACT_ACT_ENVIRONMENT']
  .map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import('react-dom/client')
const reactDom = await import('react-dom')
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/message-navigator.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, document: dom.window.document, window: dom.window,
  MutationObserver: dom.window.MutationObserver, URL, URLSearchParams,
  setTimeout: dom.window.setTimeout.bind(dom.window), clearTimeout: dom.window.clearTimeout.bind(dom.window),
  require: name => name === 'react' ? React : name === 'react-dom' ? reactDom : {},
})
const { MessageNavigator } = module.exports
const frames = new Map()
let frameId = 0
dom.window.requestAnimationFrame = callback => {
  const id = ++frameId
  frames.set(id, callback)
  return id
}
dom.window.cancelAnimationFrame = id => frames.delete(id)

const flushFrame = async () => {
  const [id, callback] = frames.entries().next().value ?? []
  assert.ok(callback, 'expected a pending animation frame')
  frames.delete(id)
  await React.act(async () => callback(Date.now()))
}

test('the single rail scans only the active transcript and each marker jumps independently', async t => {
  const total = 1000
  let inspected = 0
  let transcriptOffset = 0
  const jumps = []
  const shell = document.createElement('div')
  shell.setAttribute('data-bt-center', '')
  shell.getBoundingClientRect = () => ({ top: 0, bottom: 768, left: 0, right: 1024, width: 1024, height: 768 })
  const scroller = document.createElement('div')
  scroller.setAttribute('data-bt-scroll', '')
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 1024, width: 1024, height: 600 })
  let hiddenTranscriptInspected = 0
  const hiddenShell = document.createElement('div')
  hiddenShell.setAttribute('data-bt-center', '')
  hiddenShell.setAttribute('aria-hidden', 'true')
  hiddenShell.getBoundingClientRect = () => ({ top: 0, bottom: 1200, left: 0, right: 1600, width: 1600, height: 1200 })
  const hiddenScroller = document.createElement('div')
  hiddenScroller.setAttribute('data-bt-scroll', '')
  hiddenScroller.getBoundingClientRect = () => ({ top: 0, bottom: 1200, left: 0, right: 1600, width: 1600, height: 1200 })
  const hiddenMessage = document.createElement('div')
  hiddenMessage.setAttribute('data-bt-message-session', 'inactive')
  hiddenMessage.setAttribute('data-bt-message-role', 'prompt')
  hiddenMessage.textContent = 'Hidden conversation message'
  const hiddenQuerySelectorAll = hiddenMessage.querySelectorAll.bind(hiddenMessage)
  hiddenMessage.querySelectorAll = selector => {
    if (selector === '.bt-ububble, .bt-bubble') hiddenTranscriptInspected += 1
    return hiddenQuerySelectorAll(selector)
  }
  hiddenScroller.append(hiddenMessage)
  hiddenShell.append(hiddenScroller)
  for (let index = 0; index < total; index += 1) {
    const message = document.createElement('div')
    message.setAttribute('data-bt-message-session', 'active')
    message.setAttribute('data-bt-message-role', 'prompt')
    message.setAttribute('data-bt-message-turn', String(index))
    message.getBoundingClientRect = () => ({ top: index * 20 - transcriptOffset, bottom: index * 20 + 20 - transcriptOffset, height: 20 })
    message.scrollIntoView = options => jumps.push({ index, options })
    const bubble = document.createElement('div')
    bubble.className = 'bt-ububble'
    bubble.textContent = `Message ${index}`
    message.append(bubble)
    const querySelectorAll = message.querySelectorAll.bind(message)
    message.querySelectorAll = selector => {
      if (selector === '.bt-ububble, .bt-bubble') inspected += 1
      return querySelectorAll(selector)
    }
    scroller.append(message)
  }
  const botReply = document.createElement('div')
  botReply.setAttribute('data-bt-message-session', 'active')
  botReply.setAttribute('data-bt-message-role', 'response')
  botReply.setAttribute('data-bt-message-turn', String(total))
  const botReplyBubble = document.createElement('div')
  botReplyBubble.className = 'bt-bubble'
  botReplyBubble.textContent = 'A Bot reply should stay out of the unfiltered rail'
  botReply.append(botReplyBubble)
  scroller.append(botReply)
  const mount = document.createElement('div')
  shell.append(scroller, mount)
  document.body.append(shell, hiddenShell)
  t.after(async () => {
    await React.act(async () => root.unmount())
    shell.remove()
    hiddenShell.remove()
    dom.window.close()
    for (const [name, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })

  const root = createRoot(mount)
  const openedRooms = []
  const room = { id: 'room-active' }
  let panelView = null
  let panelYield = false
  let viewportWidth = 1600
  const navigatorProps = {
    useRoster: select => select({ roomsById: { active: room } }),
    useSessions: select => select({ byId: { active: { id: 'active', retainedBy: { mainView: 1 } } } }),
    useUi: select => select({
      details: panelView ? 'active' : null,
      view: panelView ?? 'details',
      panelYield,
      leftDrawer: false,
    }),
    useFrame: select => select({ viewport: viewportWidth, sidebarWidth: 280 }),
    useSidebarPref: select => select('open'),
    actions: { openGroupSearch: id => openedRooms.push(id) },
  }
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.ok(inspected > 0 && inspected <= 120, `first frame scanned ${inspected} transcript rows`)
  const afterFirstFrame = inspected
  await flushFrame()
  assert.ok(inspected > afterFirstFrame && inspected <= afterFirstFrame + 120,
    `second frame scanned ${inspected - afterFirstFrame} additional transcript rows`)

  let framesRun = 1
  while (frames.size > 0 && framesRun < 100) {
    await flushFrame()
    framesRun += 1
  }
  assert.equal(inspected, total)
  assert.equal(hiddenTranscriptInspected, 0, 'the navigator never scans a hidden conversation center')
  assert.ok(framesRun > 1, 'large transcripts span multiple animation frames')

  const rail = document.querySelector('.bt-message-nav-rail')
  assert.ok(rail)
  assert.equal(document.querySelectorAll('.bt-message-nav-rail').length, 1, 'only one rail is mounted for the active transcript')
  assert.equal(document.querySelector('.bt-message-nav-trigger'), null, 'the rail replaces per-session header triggers')
  assert.equal(rail.style.right, '10px', 'the rail sits against the transcript’s right edge')
  assert.equal(rail.style.position, 'fixed')
  assert.equal(rail.style.width, 'var(--bt-message-nav-collapsed-width, 20px)', 'the idle rail stays narrow on desktop and can be wider for touch')
  assert.equal(rail.classList.contains('bt-menu'), false, 'the rail is isolated from generic menu sizing')
  const searchButton = rail.querySelector('.bt-message-nav-search')
  assert.equal(rail.firstElementChild, searchButton, 'group search is the first rail item')
  assert.equal(searchButton.getAttribute('aria-label'), 'Search this group')
  await React.act(async () => searchButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
  assert.deepEqual(openedRooms, ['room-active'], 'the rail search action opens search for the active group')

  let rows = [...document.querySelectorAll('.bt-message-nav-row')]
  assert.equal(rows.length, 16, 'the nine-row viewport mounts the centered reading window plus its overscan')
  assert.equal(rows.some(row => row.textContent.includes('A Bot reply should stay out')), false,
    'the unfiltered rail lists user prompts, not Bot replies')
  assert.equal(rows[0].getAttribute('data-message-index'), '0')
  assert.equal(rows[0].parentElement.getAttribute('aria-setsize'), String(total))
  assert.equal(rows[6].getAttribute('aria-current'), 'location')
  assert.equal(rows[2].querySelector('.bt-message-nav-mark').getAttribute('aria-hidden'), 'true')

  panelView = 'details'
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.ok(document.querySelector('.bt-message-nav-search'), 'a non-work panel does not hide group search')
  panelView = 'workspace'
  viewportWidth = 900
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.ok(document.querySelector('.bt-message-nav-search'), 'a workspace panel folded for lack of room does not hide group search')
  panelYield = true
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.equal(document.querySelector('.bt-message-nav-search'), null, 'group search hides while the yielded workspace panel is shown')
  assert.ok(document.querySelector('.bt-message-nav-rail'), 'message navigation stays available while the workspace is open')
  assert.ok(document.querySelector('.bt-message-nav-row'), 'workspace visibility hides only the search control, not message markers')
  panelView = null
  panelYield = false
  viewportWidth = 1600
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.ok(document.querySelector('.bt-message-nav-search'), 'closing the workspace restores group search')

  const list = document.querySelector('.bt-message-nav-list')
  assert.equal(list.style.height, '324px', 'the rail keeps nine 36px message rows below its search item')
  assert.equal(list.style.overflowY, 'auto', 'older markers remain reachable by scrolling')
  assert.equal(list.style.overflowX, 'hidden', 'markers cannot widen the rail horizontally')
  assert.equal(list.style.flexDirection, 'column', 'message markers stay in a vertical list')
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 324 })
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => total * 36 })
  transcriptOffset = 14000
  await React.act(async () => scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
  await flushFrame()
  assert.equal(document.querySelector('.bt-message-nav-row[aria-current="location"]')?.getAttribute('data-message-index'), '706')
  assert.ok(list.scrollTop > 20000, 'the rail follows the current transcript position')
  transcriptOffset = 0
  await React.act(async () => scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
  await flushFrame()
  rows = [...document.querySelectorAll('.bt-message-nav-row')]
  assert.equal(rows[6].getAttribute('aria-current'), 'location')

  await React.act(async () => rail.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: null })))
  assert.equal(rail.getAttribute('data-expanded'), 'true', 'hover expands the snippet panel')
  await React.act(async () => rail.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
  assert.equal(rail.hasAttribute('data-expanded'), false, 'leaving the rail restores the marker-only state')

  await React.act(async () => rows[2].focus())
  assert.equal(rail.getAttribute('data-expanded'), 'true', 'keyboard focus expands the preview')
  assert.equal(rail.style.width, '320px')
  await React.act(async () => rows[2].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
  assert.equal(jumps[0].index, 2)
  assert.equal(jumps[0].options.block, 'start')
  assert.equal(scroller.children[2].classList.contains('bt-message-jump'), true)

  const secondMarker = document.querySelector('.bt-message-nav-row[data-message-index="12"]')
  await React.act(async () => secondMarker.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
  assert.equal(jumps[1].index, 12, 'a different marker keeps its own target')
  assert.equal(scroller.children[12].classList.contains('bt-message-jump'), true)

  list.scrollTop = 5000
  await React.act(async () => list.dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
  rows = [...document.querySelectorAll('.bt-message-nav-row')]
  assert.equal(rows.length, 19)
  assert.equal(rows[0].getAttribute('data-message-index'), '133')
  assert.equal(rows[0].parentElement.getAttribute('aria-posinset'), '134')
  assert.equal(rows.at(-1).getAttribute('data-message-index'), '151')
  assert.ok(list.contains(document.activeElement), 'keyboard focus stays within the virtualized list while scrolling')
  assert.equal(document.activeElement.getAttribute('data-message-index'), '143')

  list.scrollTop = 5760
  await React.act(async () => list.dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
  const updatedBubble = scroller.children[160].querySelector('.bt-ububble')
  await React.act(async () => {
    updatedBubble.textContent = 'Updated transcript text'
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const updatedRow = document.querySelector('.bt-message-nav-row[data-message-index="160"]')
  assert.equal(updatedRow.querySelector('.bt-message-nav-text').textContent, 'Updated transcript text')

  await React.act(async () => {
    scroller.replaceChildren()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  while (frames.size > 0) await flushFrame()
  assert.equal(document.querySelectorAll('.bt-message-nav-row').length, 0)
  const emptySearch = document.querySelector('.bt-message-nav-search')
  assert.ok(emptySearch, 'group search remains available when the active chat has no loaded messages')
  await React.act(async () => emptySearch.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
  assert.deepEqual(openedRooms, ['room-active', 'room-active'])

  panelView = 'workspace'
  panelYield = true
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.equal(document.querySelector('.bt-message-nav-rail'), null, 'the empty rail stays hidden when workspace mode removes its only action')
  panelView = null
  panelYield = false
  await React.act(async () => root.render(React.createElement(MessageNavigator, navigatorProps)))
  assert.ok(document.querySelector('.bt-message-nav-search'), 'closing the work panel restores group search in an empty conversation')
})
