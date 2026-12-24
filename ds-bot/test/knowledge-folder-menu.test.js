import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

// Exercise the real FolderMenu, replacing only popup geometry so this test can
// use the same browser/native folder actions without requiring a display server.
const { outputFiles } = await build({
  entryPoints: ['src/client/folder-menu.js'], bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{ name: 'popup-geometry', setup(b) {
    b.onResolve({ filter: /^\.\/model-menu\.js$/ }, () => ({ path: 'popup', namespace: 'test' }))
    b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ loader: 'js', contents: `
      import { useState, useRef } from 'react'
      export const Caret = () => null
      export function useAnchoredMenu() {
        const [isOpen, setOpen] = useState(false)
        return { isOpen, shownPlace: isOpen ? { top: 0, left: 0 } : null, leaving: false,
          button: useRef(null), menu: useRef(null), open: () => setOpen(true), close: () => setOpen(false) }
      }
    ` }))
  } }],
})

function setup(picker = 'browse') {
  const states = [], effects = []
  let i = 0, value = '', chosen = [], nativeResult = '/native', nativeCalls = 0, listed = []
  const same = (a, b) => a && b && a.length === b.length && a.every((v, n) => Object.is(v, b[n]))
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) { const n = i++; if (!(n in states)) states[n] = typeof init === 'function' ? init() : init; return [states[n], next => { states[n] = typeof next === 'function' ? next(states[n]) : next }] },
    useRef(init) { const n = i++; if (!(n in states)) states[n] = { current: init }; return states[n] },
    useEffect(fn, deps) { const n = i++; if (!same(effects[n]?.deps, deps)) { effects[n]?.cleanup?.(); effects[n] = { deps, cleanup: fn() } } },
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', 'document', outputFiles[0].text)(mod, mod.exports, name => name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}, { body: {} })
  const actions = {
    folders: async () => ({ team: '/workspace', picker, folders: [{ path: '/workspace', title: 'Workspace' }] }),
    folderList: async path => {
      listed.push(path)
      const current = path ?? '/example/library'
      if (current === '/example/library') return { path: current, crumbs: [{ path: '/' }, { path: current }], entries: [{ path: '/example/library/reference', name: 'reference' }] }
      return { path: current, crumbs: [{ path: '/' }, { path: '/example/library' }, { path: current }], entries: [] }
    },
    folderPick: async () => { nativeCalls++; return nativeResult },
  }
  const run = promise => Promise.resolve(promise)
  const draw = () => { i = 0; return mod.exports.FolderMenu({ standalone: true, value, actions, run, onPick: path => { value = path; chosen.push(path) } }) }
  const find = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out
    if (Array.isArray(tree)) { for (const child of tree) find(child, pred, out); return out }
    if (pred(tree)) out.push(tree)
    find(tree.children, pred, out)
    return out
  }
  const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(text).join('')
  const click = (tree, label) => {
    const node = find(tree, n => n.type === 'button' && text(n) === label).at(-1)
    assert.ok(node, `missing button ${label}`)
    node.props.onClick()
  }
  const open = tree => find(tree, n => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0].props.onClick()
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return { draw, find, click, open, flush, text, chosen, listed, calls: () => nativeCalls, native: result => { nativeResult = result } }
}

test('standalone folder menu browses the host and selects the exact folder, including team workspace', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.open(tree); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type === 'button' && n.props.role === 'menuitemradio' && ui.text(n).includes('Team workspace')).length, 0)
  ui.click(tree, 'Browse folders…'); await ui.flush(); tree = ui.draw()
  assert.deepEqual(ui.listed, [undefined])
  ui.click(tree, 'reference'); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Use this folder'); tree = ui.draw()
  assert.deepEqual(ui.chosen, ['/example/library/reference'])
  assert.equal(ui.calls(), 0, 'Web browsing must never call the native picker')
  ui.open(tree); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Workspace/workspace'); tree = ui.draw()
  assert.deepEqual(ui.chosen, ['/example/library/reference', '/workspace'])
  ui.open(tree); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'workspace/workspace')
  assert.deepEqual(ui.chosen, ['/example/library/reference', '/workspace', '/workspace'], 'confirming the same folder again can trigger a reimport')
})

test('standalone menu uses native picker when available and cancellation does not clear selection', async () => {
  const ui = setup('native')
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.open(tree); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Choose a folder…'); await ui.flush(); tree = ui.draw()
  assert.deepEqual(ui.chosen, ['/native'])
  ui.native(null); ui.open(tree); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Choose a folder…'); await ui.flush()
  assert.deepEqual(ui.chosen, ['/native'])
  assert.equal(ui.calls(), 2)
})
