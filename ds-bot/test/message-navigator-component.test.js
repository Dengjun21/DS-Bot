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

test('the open navigator scans across frames and renders only its virtual window', async t => {
  const total = 1000
  let inspected = 0
  const shell = document.createElement('div')
  shell.setAttribute('data-bt-center', '')
  const scroller = document.createElement('div')
  scroller.setAttribute('data-bt-scroll', '')
  scroller.getBoundingClientRect = () => ({ top: 0, height: 600, bottom: 600 })
  for (let index = 0; index < total; index += 1) {
    const message = document.createElement('div')
    message.setAttribute('data-bt-message-session', 'active')
    message.setAttribute('data-bt-message-role', 'prompt')
    message.setAttribute('data-bt-message-turn', String(index))
    message.getBoundingClientRect = () => ({ top: index * 20, bottom: index * 20 + 20, height: 20 })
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
  const mount = document.createElement('div')
  shell.append(scroller, mount)
  document.body.append(shell)
  t.after(async () => {
    await React.act(async () => root.unmount())
    shell.remove()
    dom.window.close()
    for (const [name, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })

  const root = createRoot(mount)
  await React.act(async () => root.render(React.createElement(MessageNavigator, { sessionId: 'active' })))
  const trigger = document.querySelector('.bt-message-nav-trigger')
  assert.ok(trigger)
  await React.act(async () => trigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))

  assert.ok(inspected > 0 && inspected <= 120, `first frame scanned ${inspected} transcript rows`)
  const afterFirstFrame = inspected
  await flushFrame()
  assert.ok(inspected > afterFirstFrame && inspected <= afterFirstFrame + 120,
    `second frame scanned ${inspected - afterFirstFrame} additional transcript rows`)

  let framesRun = 1
  while (inspected < total && frames.size > 0 && framesRun < 100) {
    await flushFrame()
    framesRun += 1
  }
  assert.equal(inspected, total)
  assert.ok(framesRun > 1, 'large transcripts span multiple animation frames')

  let rows = [...document.querySelectorAll('.bt-message-nav-row')]
  assert.equal(rows.length, 17, 'only the visible rows and five-row overscan on each side are mounted')
  assert.equal(rows[0].getAttribute('data-message-index'), '0')
  assert.equal(rows[0].parentElement.getAttribute('aria-setsize'), String(total))
  assert.equal(rows[6].getAttribute('aria-current'), 'location')

  const list = document.querySelector('.bt-message-nav-list')
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 380 })
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => total * 32 })
  list.scrollTop = 5000
  await React.act(async () => list.dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
  rows = [...document.querySelectorAll('.bt-message-nav-row')]
  assert.equal(rows.length, 22)
  assert.equal(rows[0].getAttribute('data-message-index'), '151')
  assert.equal(rows[0].parentElement.getAttribute('aria-posinset'), '152')
  assert.equal(rows.at(-1).getAttribute('data-message-index'), '172')
  assert.ok(list.contains(document.activeElement), 'scrolling keeps keyboard focus inside the virtualized list')
  assert.equal(document.activeElement.getAttribute('data-message-index'), '162')

  const updatedBubble = scroller.children[160].querySelector('.bt-ububble')
  await React.act(async () => {
    updatedBubble.textContent = 'Updated transcript text'
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const updatedRow = document.querySelector('.bt-message-nav-row[data-message-index="160"]')
  assert.equal(updatedRow.querySelector('.bt-message-nav-text').textContent, 'Updated transcript text')
})
