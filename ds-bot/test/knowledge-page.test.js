import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: ['src/client/knowledge-page.js'], bundle: true, format: 'cjs', platform: 'browser',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'], write: false, logLevel: 'silent',
})

function setup(readOnly = false) {
  const states = [], effects = [], memos = []
  let i = 0
  const same = (a, b) => a && b && a.length === b.length && a.every((v, n) => Object.is(v, b[n]))
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) { const n = i++; if (!(n in states)) states[n] = typeof init === 'function' ? init() : init; return [states[n], next => { states[n] = typeof next === 'function' ? next(states[n]) : next }] },
    useCallback(fn, deps) { const n = i++; if (!same(memos[n]?.deps, deps)) memos[n] = { deps, fn }; return memos[n].fn },
    useEffect(fn, deps) { const n = i++; if (!same(effects[n]?.deps, deps)) { effects[n]?.cleanup?.(); effects[n] = { deps, cleanup: fn() } } },
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, () => React)
  const calls = []
  const pending = { id: 'd1', title: 'Initial', text: 'Draft text', bot_id: 'b1', source: 'session:s' }
  let published = false
  const actions = {
    folderPick: async () => '/knowledge',
    knowledge: async (action, body = {}) => {
      calls.push([action, body])
      if (action === 'import') return { rootId: 'abcd', files: 1, created: 1, updated: 0, missing: [], skippedLinks: 0 }
      if (action === 'roots') return [{ id: 'abcd', path: '/knowledge' }]
      if (action === 'folders') return [{ category: '.', files: 1 }]
      if (action === 'files') return { total: 1, items: [{ id: 'c1', title: 'Vue', source: 'markdown:abcd:vue.md' }] }
      if (action === 'card') return { id: 'c1', title: 'Vue', text: 'Document text', source: 'vue.md' }
      if (action === 'drafts') return { total: published ? 0 : 1, items: published ? [] : [pending] }
      if (action === 'lessons') return { total: 0, items: [] }
      if (action === 'claims') return { claims: [] }
      if (action === 'approve') { published = true; return {} }
      if (action === 'sync') return { cards: 1, chunks: 2 }
      return {}
    },
  }
  const roster = { bots: [{ id: 'b1', name: 'Ada' }], ...(readOnly ? { readOnly: 'Locked' } : {}) }
  const draw = () => { i = 0; return mod.exports.KnowledgePage({ roster, actions }) }
  const find = (tree, fn, out = []) => {
    if (!tree || typeof tree !== 'object') return out
    if (Array.isArray(tree)) { for (const node of tree) find(node, fn, out); return out }
    if (fn(tree)) out.push(tree)
    find(tree.children, fn, out)
    return out
  }
  const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(text).join('')
  const click = (tree, label) => { const node = find(tree, n => n.type === 'button' && text(n) === label)[0]; assert.ok(node, `button ${label}`); node.props.onClick(); return node }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return { draw, find, click, flush, calls, text, effects }
}

test('knowledge page browses, claims and syncs, and explicitly reviews edits before approval', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const folderMenu = ui.find(tree, n => n.type?.name === 'FolderMenu')[0]
  assert.equal(folderMenu.props.standalone, true)
  folderMenu.props.onPick('/knowledge'); tree = ui.draw()
  ui.click(tree, 'Import folder'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'import' && body.path === '/knowledge'))
  const botSelect = ui.find(tree, n => n.type === 'select' && n.children.some(child => ui.text(child) === 'Ada'))[0]
  botSelect.props.onChange({ target: { value: 'b1' } }); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Claim this category for selected Bot'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'claim' && body.botId === 'b1' && body.category === '.'))
  ui.click(tree, 'Sync selected Bot'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action]) => action === 'sync'))
  ui.click(tree, 'View Vue'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Document text/)
  ui.click(tree, 'Claim this item'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'claim' && body.cardId === 'c1'))
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Edited lesson' } }); tree = ui.draw()
  ui.click(tree, 'Approve and publish'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'approve' && body.text === 'Edited lesson'))
  assert.match(ui.text(tree), /Lesson published/)
})

test('knowledge page disables owner controls in read-only mode', async () => {
  const ui = setup(true)
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /unavailable while DS Bot is read-only/)
  assert.ok(ui.find(tree, n => n.type === 'button').every(node => node.props.disabled))
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.disabled, true)
})


test('manually entering a path still enables import without selecting a folder', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const input = ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0]
  input.props.onChange({ target: { value: '/manual/path' } }); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.value, '/manual/path')
  ui.click(tree, 'Import folder'); await ui.flush()
  assert.ok(ui.calls.some(([action, body]) => action === 'import' && body.path === '/manual/path'))
})
