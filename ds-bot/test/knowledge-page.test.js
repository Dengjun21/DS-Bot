import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: { contents: `import './src/client/locales/all.js'; export { KnowledgePage } from './src/client/knowledge-page.js'; export { installLocale, setTeamTerm } from './src/client/i18n.js';`, resolveDir: process.cwd() },
  bundle: true, format: 'cjs', platform: 'browser',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'], write: false, logLevel: 'silent',
})

function setup(readOnly = false, { importError = null, pagedFiles = false, fileCount = 101, fullPages = false, indexState = null, lessonIndexState = null, claimAutoSync = null, claimsHandler = null, draftCount = 1, lessonCount = 0, approvalResult = {}, markdownDraft = null, localeEnabled = false, importMissing = [], setupState = { state: 'idle' } } = {}) {
  const states = [], effects = [], memos = []
  let i = 0, stateUpdates = 0
  const same = (a, b) => a && b && a.length === b.length && a.every((v, n) => Object.is(v, b[n]))
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) { const n = i++; if (!(n in states)) states[n] = typeof init === 'function' ? init() : init; return [states[n], next => { states[n] = typeof next === 'function' ? next(states[n]) : next; stateUpdates++ }] },
    useRef(init) { const n = i++; if (!(n in states)) states[n] = { current: init }; return states[n] },
    useCallback(fn, deps) { const n = i++; if (!same(memos[n]?.deps, deps)) memos[n] = { deps, fn }; return memos[n].fn },
    useEffect(fn, deps) { const n = i++; if (!same(effects[n]?.deps, deps)) { effects[n]?.cleanup?.(); effects[n] = { deps, cleanup: fn() } } },
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, () => React)
  const dictionaries = new Map(), listeners = new Set()
  let active = 'en'
  const locale = {
    dicts: dictionaries,
    getLocale: () => ({ active, locales: [{ id: 'en' }, { id: 'zh' }, { id: 'ru' }, { id: 'pt' }] }),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    addLanguage: () => () => {},
    register(ns, lang, dict) { if (!dictionaries.has(ns)) dictionaries.set(ns, new Map()); dictionaries.get(ns).set(lang.toLowerCase(), dict); return () => dictionaries.get(ns)?.delete(lang.toLowerCase()) },
    bind: ns => (key, params) => { const dict = dictionaries.get(ns)?.get(active.toLowerCase()); const value = dict?.[key] ?? key; return params ? value.replace(/\{(\w+)\}/g, (all, name) => name in params ? String(params[name]) : all) : value },
    setActive(value) { active = value; for (const fn of [...listeners]) fn() },
  }
  const offLocale = localeEnabled ? mod.exports.installLocale(locale) : () => {}
  const calls = []
  const pending = { id: 'd1', title: 'Initial', text: 'Draft text', bot_id: 'b1', source: 'session:s', ...markdownDraft }
  let published = false, pendingTotal = draftCount, currentIndex = indexState, currentSetup = setupState
  const actions = {
    folderPick: async () => '/knowledge',
    knowledge: async (action, body = {}) => {
      calls.push([action, body])
      if (action === 'embedding-setup-status') return currentSetup
      if (action === 'embedding-setup-start') return (currentSetup = { state: 'running', progress: { file: 'model.onnx', loaded: 5, total: 10 } })
      if (action === 'import') { if (importError) throw new Error(importError); return { rootId: 'abcd', files: 1, created: 1, updated: 0, missing: importMissing, skippedLinks: 0 } }
      if (action === 'index-status') return (body.root === 'lessons' ? lessonIndexState : currentIndex) ?? {}
      if (action === 'index-pause') return (currentIndex = { ...currentIndex, state: 'paused' })
      if (action === 'index-resume') return (currentIndex = { ...currentIndex, state: 'queued' })
      if (action === 'roots') return [{ id: 'abcd', path: '/knowledge' }]
      if (action === 'folders') return [{ category: '.', files: 2 }, { category: 'child', files: 1 }]
      if (action === 'files' && pagedFiles) { const offset = body.offset ?? 0; const count = fullPages ? Math.min(100, Math.max(0, fileCount - offset)) : Number(fileCount > offset); const first = fullPages ? offset + 1 : Math.floor(offset / 100) + 1; return { total: fileCount, items: Array.from({ length: count }, (_, i) => ({ id: `c${first + i}`, title: `File ${first + i}`, source: `markdown:abcd:file-${first + i}.md` })) } }
      if (action === 'files') return body.category === 'child' ? { total: 1, items: [{ id: 'c2', title: 'React', source: 'markdown:abcd:child/react.md' }] } : { total: 2, items: [{ id: 'c1', title: 'Vue', source: 'markdown:abcd:vue.md' }, { id: 'c2', title: 'React', source: 'markdown:abcd:child/react.md' }] }
      if (action === 'card') return { id: 'c1', title: 'Vue', text: 'Document text', source: 'vue.md' }
      if (action === 'drafts') { const total = published ? 0 : pendingTotal; const onLastPage = (body.offset ?? 0) === Math.floor(Math.max(0, total - 1) / 25) * 25; return { total, items: total && onLastPage ? [pending] : [] } }
      if (action === 'lessons') return { total: lessonCount, items: [] }
      if (action === 'claims') return claimsHandler ? claimsHandler(body) : { claims: [], autoSync: claimAutoSync }
      if (action === 'approve') { published = true; return approvalResult }
      if (action === 'preview-markdown') return { root: body.root, path: body.path, mode: body.mode, digest: body.mode === 'create' ? 'absent' : 'filehash', text: 'Existing file contents' }
      if (action === 'approve-markdown') { published = true; return { path: body.path, rootId: body.root } }
      if (action === 'reject') { pendingTotal = Math.max(0, pendingTotal - 1); return {} }
      if (action === 'sync') return { cards: 1, chunks: 2 }
      if (action === 'search') return []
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
  return { draw, find, click, flush, calls, text, effects, locale, offLocale, setTeamTerm: mod.exports.setTeamTerm, updates: () => stateUpdates }
}

test('knowledge page browses, claims and syncs, and explicitly reviews edits before approval', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const folderMenu = ui.find(tree, n => n.type?.name === 'FolderMenu')[0]
  assert.equal(folderMenu.props.standalone, true)
  folderMenu.props.onPick('/knowledge'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.calls.filter(([action, body]) => action === 'import' && body.path === '/knowledge').length, 1, 'picking a folder imports it without another click')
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
  const navigation = ui.find(tree, n => n.type === 'nav' && n.props['aria-label'] === 'Knowledge sections')[0]
  const navigationButtons = new Set(ui.find(navigation, n => n.type === 'button'))
  assert.ok(ui.find(tree, n => n.type === 'button' && !navigationButtons.has(n)).every(node => node.props.disabled))
  assert.ok([...navigationButtons].every(node => !node.props.disabled), 'navigation remains available in read-only mode')
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.disabled, true)
})


test('manually entering a path still enables import without selecting a folder', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const input = ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0]
  input.props.onChange({ target: { value: '/manual/path' } }); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.value, '/manual/path')
  ui.click(tree, 'Import / reimport folder'); await ui.flush()
  assert.ok(ui.calls.some(([action, body]) => action === 'import' && body.path === '/manual/path'))
})


test('selected files survive category changes and are claimed together for the selected Bot', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const botSelect = ui.find(tree, n => n.type === 'select' && n.children.some(child => ui.text(child) === 'Ada'))[0]
  botSelect.props.onChange({ target: { value: 'b1' } }); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const boxes = ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes.length, 2)
  boxes[0].props.onChange({ target: { checked: true } }); tree = ui.draw()
  assert.match(ui.text(tree), /1 file selected/)
  const category = ui.find(tree, n => n.type === 'select' && n.children.some(child => ui.text(child).startsWith('child (')))[0]
  category.props.onChange({ target: { value: 'child' } }); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /1 file selected/)
  ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } }); tree = ui.draw()
  assert.match(ui.text(tree), /2 files selected/)
  ui.click(tree, 'Claim selected files for selected Bot'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'claim-files' && body.botId === 'b1' && body.root === 'abcd' && JSON.stringify(body.cardIds) === '["c1","c2"]'))
  assert.match(ui.text(tree), /2 selected files claimed together/)
  assert.match(ui.text(tree), /0 files selected/)
})

test('select all files on the page and clear selection do not claim them', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Select all files on this page'); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox').filter(n => n.props.checked).length, 2)
  assert.equal(ui.calls.some(([action]) => action === 'claim-files'), false)
  ui.click(tree, 'Clear selection'); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox').filter(n => n.props.checked).length, 0)
})


test('canceling folder selection does not import; a failed automatic import is shown and can be retried', async () => {
  const ui = setup(false, { importError: 'Import is too large' })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  let menu = ui.find(tree, n => n.type?.name === 'FolderMenu')[0]
  menu.props.onPick(null); await ui.flush()
  assert.equal(ui.calls.some(([action]) => action === 'import'), false)
  menu.props.onPick('/too-large'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Import is too large/)
  assert.equal(ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0].props.value, '/too-large')
  ui.click(tree, 'Import / reimport folder'); await ui.flush()
  assert.equal(ui.calls.filter(([action]) => action === 'import').length, 2)
})


test('file selections persist between result pages', async () => {
  const ui = setup(false, { pagedFiles: true })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } }); tree = ui.draw()
  ui.click(tree, 'Next'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /101–101 of 101/)
  assert.match(ui.text(tree), /1 file selected/)
  ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } }); tree = ui.draw()
  assert.match(ui.text(tree), /2 files selected/)
  ui.click(tree, 'Previous'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.checked, true)
})


test('files can be selected across direct numbered page clicks and manual page jumps', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 1001 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.find(tree, n => n.props?.['aria-label'] === 'Files page 2').length)
  assert.ok(ui.find(tree, n => n.props?.['aria-label'] === 'Files page 11').length)
  ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } }); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page 2')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'files' && body.offset === 100))
  assert.match(ui.text(tree), /1 file selected/)
  const input = ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0]
  input.props.onChange({ target: { value: '11' } }); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Go to files page')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'files' && body.offset === 1000))
  assert.match(ui.text(tree), /1001–1001 of 1001/)
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page 11')[0].props['aria-current'], 'page')
  assert.match(ui.text(tree), /1 file selected/)
})

test('invalid page jumps stay on the current page and show an accessible error', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 1001 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const before = ui.calls.filter(([action]) => action === 'files').length
  for (const value of ['', '0', '12', '-1', '1.5', '1e2', '999999999999']) {
    ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.onChange({ target: { value } }); tree = ui.draw()
    let prevented = false
    ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() { prevented = true } }); tree = ui.draw()
    assert.equal(prevented, true)
    assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props['aria-invalid'], true)
    assert.match(ui.text(tree), /Enter a page from 1 to 11/)
  }
  assert.equal(ui.calls.filter(([action]) => action === 'files').length, before)
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page 1')[0].props['aria-current'], 'page')
})

test('draft and reviewed-lesson pagination is independent of file pagination', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 201, draftCount: 51, lessonCount: 250 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Pending proposals page 3')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'drafts' && body.offset === 50))
  ui.find(tree, n => n.props?.['aria-label'] === 'Reviewed lessons page number')[0].props.onChange({ target: { value: '3' } }); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Go to reviewed lessons page')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'lessons' && body.offset === 200))
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Pending proposals page 3')[0].props['aria-current'], 'page')
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page 1')[0].props['aria-current'], 'page')
})

test('rejecting the last proposal on a page returns to the previous valid page', async () => {
  const ui = setup(false, { draftCount: 51 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Pending proposals page 3')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Reject'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'drafts' && body.offset === 25))
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Pending proposals page 2')[0].props['aria-current'], 'page')
})


test('Enter navigates to a valid page and changing category resets the file pager', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 301 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.onChange({ target: { value: '3' } }); tree = ui.draw()
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.onKeyDown({ key: 'Enter', preventDefault() {} }); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'files' && body.offset === 200))
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.onChange({ target: { value: '4' } }); tree = ui.draw()
  ui.find(tree, n => n.type === 'select' && n.props.value === '.')[0].props.onChange({ target: { value: 'child' } }); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'files' && body.category === 'child' && body.offset === 0))
  assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.value, '')
})

test('empty and read-only lists disable their pagination controls', async () => {
  for (const [readOnly, count] of [[false, 0], [true, 201]]) {
    const ui = setup(readOnly, { pagedFiles: true, fileCount: count })
    let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
    assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Files page number')[0].props.disabled, true)
    assert.equal(ui.find(tree, n => n.props?.['aria-label'] === 'Go to files page')[0].props.disabled, true)
  }
})


test('file list uses a stable keyboard-accessible scroll window and resets its scroll on navigation', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 201 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const window = ui.find(tree, n => n.props?.['aria-label'] === 'Files on this page')[0]
  assert.equal(window.props.role, 'region')
  assert.equal(window.props.tabIndex, 0)
  assert.match(window.props.className, /kn-file-window/)
  const css = ui.text(ui.find(tree, n => n.type === 'style')[0])
  assert.match(css, /\.kn-file-window\{height:clamp\(12rem,35vh,22rem\)/)
  assert.match(css, /overflow-y:auto/)
  const section = ui.find(tree, n => n.type === 'section' && ui.find(n, child => child === window).length)[0]
  assert.ok(section.children.indexOf(window) < section.children.findIndex(n => n?.props?.['aria-label'] === 'Files pages'), 'pager is outside and below the scrolling window')
  const element = { scrollTop: 200 }
  window.props.ref.current = element
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page 2')[0].props.onClick(); tree = ui.draw()
  assert.equal(element.scrollTop, 0)
  await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  element.scrollTop = 100
  ui.find(tree, n => n.type === 'select' && n.props.value === '.')[0].props.onChange({ target: { value: 'child' } }); tree = ui.draw()
  assert.equal(element.scrollTop, 0)
})


test('selecting all files on a long page includes items outside the scroll window', async () => {
  const ui = setup(false, { pagedFiles: true, fileCount: 101, fullPages: true })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Select all files on this page'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /100 files selected/)
  assert.equal(ui.find(tree, n => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked).length, 100)
  ui.find(tree, n => n.props?.['aria-label'] === 'Files page 2')[0].props.onClick(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Select all files on this page'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /101 files selected/)
})


test('indexing progress and pause/resume controls are shown for the selected root', async () => {
  const ui = setup(false, { indexState: { state: 'running', total: 20, embedded: 8, pending: 12 } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Semantic indexing: running · 8 \/ 20 chunks indexed/)
  ui.click(tree, 'Pause indexing / sync'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'index-pause' && body.root === 'abcd'))
  assert.match(ui.text(tree), /Semantic indexing: paused/)
  ui.click(tree, 'Start / resume indexing'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'index-resume' && body.root === 'abcd'))
  assert.match(ui.text(tree), /Semantic indexing: queued/)
})


test('automatic sync status and retry are visible even when indexing is already complete', async () => {
  const ui = setup(false, { indexState: { state: 'error:copy failed', total: 20, embedded: 20, pending: 0, lastSync: null } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /failed — copy failed/)
  ui.click(tree, 'Start / resume indexing'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action]) => action === 'index-resume'))
})

test('completed indexing reports the number of automatically synced Bots', async () => {
  const ui = setup(false, { indexState: { state: 'complete', total: 20, embedded: 20, pending: 0, lastSync: { at: 1, bots: 2, truncated: false } } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Automatically synced 2 Bots/)
})


test('failed automatic claim sync warns that removed content may remain accessible', async () => {
  const ui = setup(false, { claimAutoSync: { state: 'error:copy failed' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const bot = ui.find(tree, n => n.type === 'select' && n.children.some(child => ui.text(child) === 'Ada'))[0]
  bot.props.onChange({ target: { value: 'b1' } }); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Automatic Bot update failed: copy failed/)
  assert.match(ui.text(tree), /Removed content may still be available/)
  assert.equal(ui.find(tree, n => n.props?.role === 'alert').length, 1)
})


test('a stale claims response cannot hide a newly queued Bot update', async () => {
  const pending = []
  const ui = setup(false, { claimsHandler: () => new Promise(resolve => pending.push(resolve)) })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const bot = ui.find(tree, n => n.type === 'select' && n.children.some(child => ui.text(child) === 'Ada'))[0]
  bot.props.onChange({ target: { value: 'b1' } }); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(pending.length, 1)
  ui.click(tree, 'Claim this category for selected Bot'); await ui.flush(); tree = ui.draw()
  assert.equal(pending.length, 2)
  pending[1]({ claims: [], autoSync: { state: 'queued' } }); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Updating Bot copy/)
  pending[0]({ claims: [], autoSync: { state: 'complete' } }); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Updating Bot copy/)
  assert.doesNotMatch(ui.text(tree), /Bot copy updated/)
})


test('lesson indexing progress, pause and retry are exposed independently of folder indexing', async () => {
  const ui = setup(false, { lessonIndexState: { state: 'running', total: 3, embedded: 1, pending: 2 } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Lesson indexing: running · 1 \/ 3/)
  ui.click(tree, 'Pause lesson indexing / sync'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'index-pause' && body.root === 'lessons'))
  ui.click(tree, 'Start / resume lesson indexing'); await ui.flush()
  assert.ok(ui.calls.some(([action, body]) => action === 'index-resume' && body.root === 'lessons'))
})

test('approval reports publication separately when lesson indexing cannot be queued', async () => {
  const ui = setup(false, { approvalResult: { indexError: 'disk is full' }, lessonIndexState: { state: 'idle', total: 1, embedded: 0, pending: 1 } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Approve and publish'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Lesson published, but indexing could not start: disk is full/)
  assert.ok(ui.find(tree, n => n.type === 'button' && ui.text(n) === 'Start / resume lesson indexing').length)
})


test('Markdown publication requires explicit review and invalidates a stale preview', async () => {
  const ui = setup(false, { markdownDraft: { target_path: 'new/category/lesson.md', target_mode: 'create' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Target folder: \/knowledge/)
  const publish = () => ui.find(tree, n => n.type === 'button' && ui.text(n) === 'Approve and write Markdown')[0]
  assert.equal(publish().props.disabled, true)
  ui.click(tree, 'Review target file'); await ui.flush(); tree = ui.draw()
  assert.equal(publish().props.disabled, false)
  const input = ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'category/lesson.md')[0]
  input.props.onChange({ target: { value: 'other/lesson.md' } }); tree = ui.draw()
  assert.equal(publish().props.disabled, true)
  ui.click(tree, 'Review target file'); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Approve and write Markdown'); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'approve-markdown' && body.path === 'other/lesson.md' && body.digest === 'absent'))
  assert.match(ui.text(tree), /Markdown published/)
})

test('Markdown update shows existing file contents before approval', async () => {
  const ui = setup(false, { markdownDraft: { target_path: 'child/react.md', target_mode: 'update' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review target file'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Current file contents/)
  assert.match(ui.text(tree), /Existing file contents/)
})


test('Knowledge page follows live DS Bot language changes without losing a draft or status', async () => {
  const ui = setup(false, { localeEnabled: true, markdownDraft: { target_path: 'new/lesson.md', target_mode: 'create' }, indexState: { state: 'running', total: 3, embedded: 1, pending: 2 } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.click(tree, 'Review'); await ui.flush(); tree = ui.draw()
  const before = ui.updates()
  ui.locale.setActive('zh'); assert.ok(ui.updates() > before, 'locale change triggers a component update')
  tree = ui.draw()
  assert.match(ui.text(tree), /知识库/)
  assert.match(ui.text(tree), /语义索引/)
  assert.match(ui.text(tree), /审核目标文件/)
  assert.equal(ui.find(tree, n => n.type === 'textarea')[0].props.value, 'Draft text')
  for (const [lang, title] of [['zh-TW', '知識庫'], ['ja', '知識ライブラリ'], ['ko', '지식 라이브러리'], ['es', 'Biblioteca de conocimiento'], ['fr', 'Bibliothèque de connaissances'], ['de', 'Wissensbibliothek'], ['ru', 'Библиотека знаний'], ['pt', 'Biblioteca de conhecimento']]) {
    ui.locale.setActive(lang); tree = ui.draw()
    assert.ok(ui.text(tree).includes(title), `${lang} page follows selected language`)
    assert.equal(ui.find(tree, n => n.type === 'textarea')[0].props.value, 'Draft text')
  }
  ui.locale.setActive('en'); tree = ui.draw()
  assert.match(ui.text(tree), /Knowledge library/)
  for (const effect of ui.effects) effect?.cleanup?.()
  ui.offLocale()
})

test('an existing notice follows the active language', async () => {
  const ui = setup(false, { localeEnabled: true, pagedFiles: true, fileCount: 1001 })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0].props.onChange({ target: { value: '/knowledge' } }); tree = ui.draw()
  ui.click(tree, 'Import / reimport folder'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Imported 1 files/)
  ui.locale.setActive('zh'); tree = ui.draw()
  assert.match(ui.text(tree), /已导入 1 个文件/)
  ui.locale.setActive('ru'); tree = ui.draw()
  assert.match(ui.text(tree), /Импортировано файлов: 1/)
  for (const effect of ui.effects) effect?.cleanup?.()
  ui.offLocale()
})


test('known publication errors and their recovery guidance change language without hiding details', async () => {
  const ui = setup(false, { localeEnabled: true, importError: 'The Markdown file was written, but publication did not finish: File changed since review. Review it again before publishing. Retry this proposal unchanged.' })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0].props.onChange({ target: { value: '/knowledge' } }); tree = ui.draw()
  ui.click(tree, 'Import / reimport folder'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Retry this proposal unchanged/)
  ui.locale.setActive('zh'); tree = ui.draw()
  assert.match(ui.text(tree), /发布未完成/)
  assert.match(ui.text(tree), /文件自审核后已更改/)
  ui.locale.setActive('pt'); tree = ui.draw()
  assert.match(ui.text(tree), /publicação não terminou/)
  assert.match(ui.text(tree), /arquivo mudou desde a revisão/)
  for (const effect of ui.effects) effect?.cleanup?.()
  ui.offLocale()
})

test('user-provided paths remain unchanged when a team term and language are selected', async () => {
  const ui = setup(false, { localeEnabled: true, importMissing: [{ path: 'Bot notes/My Bot.md' }] })
  ui.setTeamTerm('assistant')
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  ui.find(tree, n => n.type === 'input' && n.props.placeholder === 'Absolute path on this computer')[0].props.onChange({ target: { value: '/Bot notes' } }); tree = ui.draw()
  ui.click(tree, 'Import / reimport folder'); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Bot notes\/My Bot\.md/)
  ui.locale.setActive('zh'); tree = ui.draw()
  assert.match(ui.text(tree), /Bot notes\/My Bot\.md/)
  ui.setTeamTerm('bot')
  for (const effect of ui.effects) effect?.cleanup?.()
  ui.offLocale()
})


test('empty review sections are informative and omit unnecessary pagination', async () => {
  const ui = setup(false, { draftCount: 0, lessonCount: 0, fileCount: 0, pagedFiles: true })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /No proposals waiting for review/)
  assert.match(ui.text(tree), /No reviewed lessons yet/)
  assert.match(ui.text(tree), /No files in this category/)
  assert.equal(ui.find(tree, n => n.type === 'nav' && n.props['aria-label'] === 'Pending proposals pages').length, 0)
  assert.equal(ui.find(tree, n => n.type === 'nav' && n.props['aria-label'] === 'Reviewed lessons pages').length, 0)
})

test('section navigation moves focus and proposal reviews have distinct accessible actions', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const nav = ui.find(tree, n => n.type === 'nav' && n.props['aria-label'] === 'Knowledge sections')[0]
  const proposalSection = ui.find(tree, n => n.type === 'section' && n.children.some(c => c?.type === 'h3' && ui.text(c).startsWith('Pending proposals')))[0]
  let scrolled = false, focused = false
  proposalSection.props.ref({ scrollIntoView() { scrolled = true }, focus() { focused = true } })
  ui.find(nav, n => n.type === 'button' && ui.text(n) === 'Pending proposals (1)')[0].props.onClick()
  assert.ok(scrolled && focused)
  const reviewButton = ui.find(tree, n => n.type === 'button' && n.props['aria-label'] === 'Review Initial')[0]
  assert.ok(reviewButton)
  reviewButton.props.onClick(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.props?.role === 'region' && n.props['aria-label'] === 'Review proposal').length, 1)
  assert.ok(ui.find(tree, n => n.type === 'button' && ui.text(n) === 'Approve and publish')[0].props.className.includes('kn-primary'))
  assert.ok(ui.find(tree, n => n.type === 'button' && ui.text(n) === 'Reject')[0].props.className.includes('kn-danger'))
  assert.equal(ui.calls.some(([action]) => action === 'approve'), false)
})

test('search submits with Enter while ignoring composition and empty searches', async () => {
  const ui = setup()
  let tree = ui.draw(); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  const input = () => ui.find(tree, n => n.props?.['aria-label'] === 'Search knowledge text')[0]
  input().props.onKeyDown({ key: 'Enter', preventDefault() {} }); await ui.flush()
  assert.equal(ui.calls.filter(([action]) => action === 'search').length, 0)
  input().props.onChange({ target: { value: 'garden' } }); tree = ui.draw()
  input().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault() {} }); await ui.flush()
  assert.equal(ui.calls.filter(([action]) => action === 'search').length, 0)
  input().props.onKeyDown({ key: 'Enter', preventDefault() {} }); await ui.flush(); tree = ui.draw()
  assert.ok(ui.calls.some(([action, body]) => action === 'search' && body.query === 'garden'))
  assert.match(ui.text(tree), /0 results/)
})

test('model preparation explains resources, starts only on request and shows file progress', async () => {
  const ui = setup(false, { setupState: { state: 'idle' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /large model/)
  assert.equal(ui.calls.some(([action]) => action === 'embedding-setup-start'), false)
  ui.click(tree, 'Download and prepare model'); await ui.flush(); tree = ui.draw()
  assert.equal(ui.calls.filter(([action]) => action === 'embedding-setup-start').length, 1)
  assert.match(ui.text(tree), /model.onnx/)
  const bar = ui.find(tree, n => n.type === 'progress')[0]
  assert.equal(bar.props.value, 5)
  assert.equal(bar.props.max, 10)
  assert.equal(bar.props['aria-label'], 'Current file download progress')
})

test('model setup failure offers retry, and read-only mode prevents it', async () => {
  const ui = setup(true, { setupState: { state: 'error' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.match(ui.text(tree), /Model setup failed/)
  const retry = ui.find(tree, n => n.type === 'button' && ui.text(n) === 'Retry model setup')[0]
  assert.equal(retry.props.disabled, true)
})

test('model setup copy follows each supported language', async () => {
  const ui = setup(false, { localeEnabled: true, setupState: { state: 'idle' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  for (const [lang, title] of [['zh', '设置知识库'], ['zh-TW', '設定知識庫'], ['ja', 'ナレッジを設定'], ['ko', '지식 설정'], ['es', 'Configurar conocimiento'], ['fr', 'Configurer les connaissances'], ['de', 'Wissen einrichten'], ['ru', 'Настроить знания'], ['pt', 'Configurar conhecimento']]) {
    ui.locale.setActive(lang); tree = ui.draw()
    assert.ok(ui.text(tree).includes(title), `${lang} translates setup`)
    assert.ok(!ui.text(tree).includes('Semantic search uses a local model.'), `${lang} translates the resource explanation`)
  }
  for (const effect of ui.effects) effect?.cleanup?.()
  ui.offLocale()
})

test('a new user can start setup before Knowledge is registered', async () => {
  const ui = setup(false, { setupState: { state: 'not-registered' } })
  let tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.disabled, true)
  ui.click(tree, 'Download and prepare model'); await ui.flush(); tree = ui.draw(); await ui.flush(); tree = ui.draw()
  assert.equal(ui.calls.filter(([action]) => action === 'embedding-setup-start').length, 1)
  assert.ok(ui.calls.some(([action]) => action === 'roots'))
  assert.match(ui.text(tree), /continues in the background/)
  assert.equal(ui.find(tree, n => n.type?.name === 'FolderMenu')[0].props.disabled, true, 'wait until the model finishes before importing')
})
