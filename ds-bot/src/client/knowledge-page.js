import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { FolderMenu } from './folder-menu.js'
import { KNOWLEDGE_STYLES } from './knowledge-styles.js'
import { dateLocale, hostText, subscribeLocale, t } from './i18n.js'

const lastPageOffset = (total, size) => total > 0 ? Math.floor((total - 1) / size) * size : 0

// Translate the template before inserting user-provided titles, paths and content.
const kt = (key, params) => {
  const template = t(key)
  return params ? template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match) : template
}

// Known host errors use locale dictionaries; unknown OS/worker details are preserved.
const knowledgeError = message => {
  const text = String(message ?? '')
  const interrupted = /^The Markdown file was written, but publication did not finish: (.*)\. Retry this proposal unchanged\.$/.exec(text)
  return interrupted ? kt('The Markdown file was written, but publication did not finish: {error}. Retry this proposal unchanged.', { error: hostText(interrupted[1]) }) : hostText(text)
}

// Owner-only management. Never send these operations through an agent tool.
export function KnowledgePage({ roster, actions }) {
  const sectionRefs = useRef({})
  const [roots, setRoots] = useState([])
  const [folderPath, setFolderPath] = useState('')
  const [root, setRoot] = useState('')
  const [folders, setFolders] = useState([])
  const [category, setCategory] = useState('.')
  const [files, setFiles] = useState({ items: [], total: 0 })
  const [indexStatus, setIndexStatus] = useState(null)
  const [modelSetup, setModelSetup] = useState(null)
  const setupGeneration = useRef(0)
  const [selectedFiles, setSelectedFiles] = useState([])
  const [fileOffset, setFileOffset] = useState(0)
  const fileWindow = useRef(null)
  const [pageInputs, setPageInputs] = useState({})
  const [pageErrors, setPageErrors] = useState({})
  const [card, setCard] = useState(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState(null)
  const [bot, setBot] = useState('')
  const [claims, setClaims] = useState({ claims: [] })
  const claimsGeneration = useRef(0)
  const [drafts, setDrafts] = useState({ items: [], total: 0 })
  const [draftOffset, setDraftOffset] = useState(0)
  const [lessonOffset, setLessonOffset] = useState(0)
  const [lessons, setLessons] = useState({ items: [], total: 0 })
  const [lessonIndexStatus, setLessonIndexStatus] = useState(null)
  const [draft, setDraft] = useState(null)
  const reviewRef = useRef(null)
  useEffect(() => { if (draft) reviewRef.current?.focus?.() }, [draft?.id])
  const [tags, setTags] = useState('')
  const [publishMode, setPublishMode] = useState('note')
  const [markdownPath, setMarkdownPath] = useState('')
  const [markdownPreview, setMarkdownPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(null)
  const [, setLocaleRevision] = useState(0)
  useEffect(() => subscribeLocale(() => setLocaleRevision(value => value + 1)), [])
  const notify = (key, params) => setNotice({ key, params })
  const readOnly = Boolean(roster?.readOnly)
  const canManage = modelSetup?.state !== 'not-registered' && modelSetup?.state !== 'running'
  const call = actions.knowledge
  const refreshRoots = useCallback(async () => { const list = await call('roots'); setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? '') }, [call])
  const refreshDrafts = useCallback(async () => { const value = await call('drafts', { offset: draftOffset }); setDrafts(value); if (draftOffset > 0 && draftOffset >= value.total) setDraftOffset(lastPageOffset(value.total, 25)) }, [call, draftOffset])
  const refreshLessons = useCallback(async () => { const value = await call('lessons', { offset: lessonOffset }); setLessons(value); if (lessonOffset > 0 && lessonOffset >= value.total) setLessonOffset(lastPageOffset(value.total, 100)) }, [call, lessonOffset])
  const refreshClaims = useCallback(async () => { const request = ++claimsGeneration.current; if (!bot) { setClaims({ claims: [] }); return } try { const value = await call('claims', { botId: bot }); if (request === claimsGeneration.current) setClaims(value) } catch (error) { if (request === claimsGeneration.current) throw error } }, [call, bot])
  useEffect(() => { let live = true; if (!canManage) return () => { live = false }; Promise.all([call('roots'), call('drafts', { offset: draftOffset }), call('lessons', { offset: lessonOffset })]).then(([list, pending, notes]) => { if (!live) return; setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? ''); setDrafts(pending); setLessons(notes); if (draftOffset > 0 && draftOffset >= pending.total) setDraftOffset(lastPageOffset(pending.total, 25)); if (lessonOffset > 0 && lessonOffset >= notes.total) setLessonOffset(lastPageOffset(notes.total, 100)) }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, draftOffset, lessonOffset, canManage])
  useEffect(() => { let live = true; setFolders([]); setFiles({ items: [], total: 0 }); setCard(null); if (root) call('folders', { root }).then(list => { if (live) { setFolders(list); setCategory(current => list.some(row => row.category === current) ? current : list[0]?.category ?? '.') } }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root])
  useEffect(() => { if (fileWindow.current) fileWindow.current.scrollTop = 0 }, [root, category, fileOffset])
  useEffect(() => { let live = true; setFiles({ items: [], total: 0 }); setCard(null); if (root && folders.some(row => row.category === category)) call('files', { root, category, offset: fileOffset }).then(value => { if (live) { setFiles(value); if (fileOffset > 0 && fileOffset >= value.total) setFileOffset(lastPageOffset(value.total, 100)) } }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root, category, fileOffset, folders])
  useEffect(() => { let live = true, inFlight = false; const refresh = () => { if (inFlight) return; inFlight = true; const request = ++setupGeneration.current; return call('embedding-setup-status').then(value => { if (live && request === setupGeneration.current) setModelSetup(value) }).catch(() => {}).finally(() => { inFlight = false }) }; void refresh(); const timer = setInterval(refresh, 2000); return () => { live = false; clearInterval(timer) } }, [call])
  useEffect(() => { let live = true; setIndexStatus(null); if (!root) return () => { live = false }; const refresh = () => call('index-status', { root }).then(value => { if (live && value?.state) setIndexStatus(value) }).catch(() => {}); void refresh(); const timer = setInterval(refresh, 2000); return () => { live = false; clearInterval(timer) } }, [call, root])
  useEffect(() => { let live = true; if (!canManage) return () => { live = false }; const refresh = () => call('index-status', { root: 'lessons' }).then(value => { if (live && value?.state) setLessonIndexStatus(value) }).catch(() => {}); void refresh(); const timer = setInterval(refresh, 2000); return () => { live = false; clearInterval(timer) } }, [call, canManage])
  useEffect(() => { let live = true; const refresh = () => { void refreshClaims().catch(e => { if (live) setError(e.message) }) }; refresh(); const timer = bot ? setInterval(refresh, 2000) : null; return () => { live = false; claimsGeneration.current++; if (timer) clearInterval(timer) } }, [bot, refreshClaims])
  useEffect(() => { let live = true; if (bot && indexStatus?.state === 'complete' && indexStatus.lastSync?.at) void refreshClaims().catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [bot, indexStatus?.state, indexStatus?.lastSync?.at, refreshClaims])
  useEffect(() => { let live = true; if (bot && lessonIndexStatus?.state === 'complete' && lessonIndexStatus.lastSync?.at) void refreshClaims().catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [bot, lessonIndexStatus?.state, lessonIndexStatus?.lastSync?.at, refreshClaims])
  const run = async (fn) => { setBusy(true); setError(''); setNotice(null); try { await fn() } catch (e) { setError(e?.message ?? String(e)) } finally { setBusy(false) } }
  const button = (label, fn, disabled = false, params, options = {}) => h('button', { type: 'button', className: `bt-soft bt-soft-sm${options.tone ? ` kn-${options.tone}` : ''}`, 'aria-label': options.ariaLabel ? kt(options.ariaLabel, params) : undefined, disabled: busy || readOnly || disabled || (!canManage && !options.setup), onClick: () => void run(fn) }, kt(label, params))
  const indexing = (id, value, setValue) => {
    if (!value) return null
    const isLesson = id === 'lessons'
    const label = kt(isLesson ? 'Lesson indexing' : 'Semantic indexing')
    const state = value.state
    const states = { idle: kt('idle'), queued: kt('queued'), running: kt('running'), syncing: kt('syncing'), paused: kt('paused'), complete: kt('complete') }
    const stateLabel = state.startsWith('error:') ? kt('failed — {error}', { error: knowledgeError(state.slice(6)) }) : (states[state] ?? state)
    const message = state === 'disabled' ? kt('{label} is disabled.', { label }) : kt('{label}: {state} · {embedded} / {total} chunks indexed.', { label, state: stateLabel, embedded: value.embedded, total: value.total }) + (state === 'complete' && value.lastSync ? ' ' + kt('Automatically synced {count} {bots}{limit}.', { count: value.lastSync.bots, bots: value.lastSync.bots === 1 ? kt('Bot') : kt('Bots'), limit: value.lastSync.truncated ? kt(' (claim limit reached)') : '' }) : state === 'complete' ? ' ' + kt('No automatic sync recorded for this completed index.') : ' ' + kt('Matching Bots sync automatically after indexing.'))
    return h('div', { className: 'kn-index-status', role: 'status', 'aria-label': label }, message,
      state !== 'disabled' && !readOnly ? h('div', { className: 'kn-row' },
        ['running', 'queued', 'syncing'].includes(state) ? button(isLesson ? 'Pause lesson indexing / sync' : 'Pause indexing / sync', async () => setValue(await call('index-pause', { root: id }))) :
          value.pending || state === 'paused' || state.startsWith('error:') ? button(isLesson ? 'Start / resume lesson indexing' : 'Start / resume indexing', async () => setValue(await call('index-resume', { root: id }))) : null) : null)
  }
  const openCard = async id => setCard(await call('card', { id }))
  const search = async () => setResults(await call('search', { query }))
  const sectionRef = name => node => { sectionRefs.current[name] = node }
  const jumpToSection = name => { const node = sectionRefs.current[name]; node?.scrollIntoView?.({ block: 'start' }); node?.focus?.({ preventScroll: true }) }
  const importFolder = async path => {
    notify('Importing folder…')
    const result = await call('import', { path })
    await refreshRoots()
    setRoot(result.rootId)
    setIndexStatus(result.index ?? null)
    setCategory('.')
    setFileOffset(0)
    clearPageInput('files')
    setSelectedFiles([])
    setFolders(await call('folders', { root: result.rootId }))
    notify('Imported {files} files; {created} new, {updated} updated, {missing} missing, {skipped} links skipped.{details}', { files: result.files, created: result.created, updated: result.updated, missing: result.missing.length, skipped: result.skippedLinks, details: () => result.missing.length ? ' ' + kt('Missing: {paths}', { paths: result.missing.slice(0, 10).map(item => item.path).join(', ') + (result.missing.length > 10 ? ' …' : '') }) : '' })
  }
  const pickFolder = path => {
    if (!path || busy || readOnly) return
    setFolderPath(path)
    return run(() => importFolder(path))
  }
  const toggleFile = (id, checked) => {
    setSelectedFiles(current => checked ? (current.includes(id) || current.length >= 1000 ? current : [...current, id]) : current.filter(item => item !== id))
  }
  const clearPageInput = key => {
    setPageInputs(current => ({ ...current, [key]: '' }))
    setPageErrors(current => ({ ...current, [key]: '' }))
  }
  const page = (key, label, offset, total, size, set) => {
    if (key !== 'files' && total <= size) return null
    const pages = Math.max(1, Math.ceil(total / size))
    const current = Math.min(pages, Math.floor(offset / size) + 1)
    const numbers = [...new Set([1, current - 1, current, current + 1, pages])].filter(number => number >= 1 && number <= pages).sort((a, b) => a - b)
    const move = number => { clearPageInput(key); set((number - 1) * size) }
    const jump = () => {
      const raw = (pageInputs[key] ?? '').trim()
      const number = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number < 1 || number > pages) {
        setPageErrors(currentErrors => ({ ...currentErrors, [key]: pages }))
        return
      }
      move(number)
    }
    const disabled = busy || readOnly || !canManage || total === 0
    const choices = []
    for (const [index, number] of numbers.entries()) {
      if (index > 0 && number - numbers[index - 1] > 1) choices.push(h('span', { key: `gap-${number}`, 'aria-hidden': true }, '…'))
      choices.push(h('button', { key: number, type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || number === current, 'aria-current': number === current ? 'page' : undefined, 'aria-label': kt('{label} page {number}', { label: kt(label), number }), onClick: () => move(number) }, String(number)))
    }
    return h('nav', { className: 'kn-pager', 'aria-label': kt('{label} pages', { label: kt(label) }) },
      h('div', { className: 'kn-row' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || current <= 1, onClick: () => move(current - 1) }, kt('Previous')),
        ...choices,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || current >= pages, onClick: () => move(current + 1) }, kt('Next')),
        h('span', null, kt('{first}–{last} of {total}', { first: total ? offset + 1 : 0, last: Math.min(offset + size, total), total }))),
      h('div', { className: 'kn-row' }, h('span', null, kt('Page {current} of {pages}', { current: total ? current : 0, pages: total ? pages : 0 })),
        h('input', { className: 'kn-page-number', type: 'text', inputMode: 'numeric', pattern: '[0-9]*', maxLength: 16, placeholder: kt('Page'), value: pageInputs[key] ?? '', disabled, 'aria-label': kt('{label} page number', { label: kt(label) }), 'aria-invalid': Boolean(pageErrors[key]) || undefined, onChange: e => { const value = e.target.value; setPageInputs(previous => ({ ...previous, [key]: value })); setPageErrors(previous => ({ ...previous, [key]: '' })) }, onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); jump() } } }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, 'aria-label': kt('Go to {label} page', { label: kt(label).toLocaleLowerCase(dateLocale()) }), onClick: jump }, kt('Go'))),
      pageErrors[key] ? h('span', { className: 'bt-error', role: 'alert' }, kt('Enter a page from 1 to {pages}.', { pages: pageErrors[key] })) : null)
  }
  return h('div', { className: 'kn-page', 'aria-busy': busy || undefined },
    h('style', null, KNOWLEDGE_STYLES),
    h('h2', null, kt('Knowledge library')),
    h('p', { className: 'kn-muted' }, kt('Your imported knowledge and reviewed lessons are separate from each Bot’s personal memory. Claim changes and finished indexing automatically update affected Bots.')),
    h('nav', { className: 'kn-jump', 'aria-label': kt('Knowledge sections') },
      ...[['import', 'Import and browse'], ['bots', 'Bot knowledge'], ['search', 'Search knowledge'], ['lessons', 'Reviewed lessons'], ['proposals', 'Pending proposals ({count})']].map(([id, label]) => h('button', { key: id, type: 'button', onClick: () => jumpToSection(id) }, kt(label, id === 'proposals' ? { count: drafts.total } : undefined)))),
    modelSetup && modelSetup.state !== 'disabled' ? h('section', null,
      h('h3', null, kt('Set up Knowledge')),
      h('p', { className: 'kn-muted' }, kt('Semantic search uses a local model. Setup downloads a large model and needs free disk space, memory and CPU. Internet access is required for the download.')),
      modelSetup.state === 'running' ? h('div', { role: 'status', 'aria-live': 'polite' },
        h('p', null, kt('Preparing the model…')),
        h('p', { className: 'kn-muted' }, kt('The download continues in the background while DS Bot is open.')),
        modelSetup.progress?.file ? h('p', { className: 'kn-muted' }, modelSetup.progress.file) : null,
        modelSetup.progress?.total ? h('progress', { max: modelSetup.progress.total, value: Math.min(modelSetup.progress.loaded ?? 0, modelSetup.progress.total), 'aria-label': kt('Current file download progress') }) : h('progress', { 'aria-label': kt('Current file download progress') })) : null,
      modelSetup.state === 'ready' ? h('p', { role: 'status' }, kt('The model is ready. Import a folder to start indexing.')) : null,
      modelSetup.state === 'error' ? h('p', { className: 'kn-error', role: 'alert' }, kt('Model setup failed. Check your internet connection, free disk space and embedding runtime, then retry.')) : null,
      modelSetup.state !== 'running' && modelSetup.state !== 'ready' ? button(modelSetup.state === 'error' ? 'Retry model setup' : 'Download and prepare model', async () => { setupGeneration.current++; const value = await call('embedding-setup-start'); setupGeneration.current++; setModelSetup(value) }, false, undefined, { setup: true }) : null) : null,
    readOnly ? h('p', { role: 'status' }, kt('Knowledge management is unavailable while DS Bot is read-only.')) : null,
    error && (canManage || modelSetup?.state === 'not-registered' && error !== 'Knowledge plugin is not active. Check plugin settings and try again.') ? h('p', { className: 'kn-error', role: 'alert' }, knowledgeError(error)) : null,
    notice ? h('p', { role: 'status', className: 'kn-feedback' }, kt(notice.key, Object.fromEntries(Object.entries(notice.params ?? {}).map(([key, value]) => [key, typeof value === 'function' ? value() : value])))) : null,
    h('section', { ref: sectionRef('import'), tabIndex: -1 }, h('h3', null, kt('Import and browse')),
      h('p', { className: 'kn-muted' }, kt('Choosing a folder imports Markdown recursively into the local library without changing the source files. Reimport to pick up changes; missing files are reported, not removed.')),
      h('label', null, kt('Folder path') + ' ', h('input', { value: folderPath, maxLength: 4096, disabled: busy || readOnly || !canManage, onChange: e => setFolderPath(e.target.value), placeholder: kt('Absolute path on this computer') })),
      h('div', { className: 'kn-row' }, h(FolderMenu, { value: folderPath, standalone: true, actions, run: promise => run(() => promise), onPick: pickFolder, disabled: busy || readOnly || !canManage }), button('Import / reimport folder', () => importFolder(folderPath), !folderPath.trim())),
      h('label', null, kt('Imported folder') + ' ', h('select', { value: root, disabled: busy || readOnly || !canManage, onChange: e => { setRoot(e.target.value); setMarkdownPreview(null); setCategory('.'); setFileOffset(0); clearPageInput('files'); setSelectedFiles([]) } }, h('option', { value: '' }, kt('Select folder')), ...roots.map(row => h('option', { key: row.id, value: row.id }, row.path)))),
      indexing(root, indexStatus, setIndexStatus),
      h('label', null, kt('Category') + ' ', h('select', { value: category, onChange: e => { setCategory(e.target.value); setFileOffset(0); clearPageInput('files') }, disabled: busy || readOnly || !canManage || !root }, ...folders.map(row => h('option', { key: row.category, value: row.category }, `${row.category} (${row.files})`)))),
      button('Claim this category for selected Bot', async () => { await call('claim', { botId: bot, root, category }); await refreshClaims(); notify('Category claimed. Updating the Bot’s copy automatically.') }, !bot || !root || folders.length === 0),
      h('p', { className: 'kn-muted' }, kt('{count} {files} selected across this folder (up to 1000). Selection is kept when changing categories or pages; a batch is one claim.', { count: selectedFiles.length, files: selectedFiles.length === 1 ? kt('file') : kt('files') })),
      h('div', { className: 'kn-row' },
        button('Select all files on this page', async () => { const next = [...new Set([...selectedFiles, ...files.items.map(item => item.id)])]; if (next.length > 1000) throw new Error('At most 1000 files can be selected.'); setSelectedFiles(next) }, files.items.length === 0),
        button('Clear selection', async () => setSelectedFiles([]), selectedFiles.length === 0),
        button('Claim selected files for selected Bot', async () => { await call('claim-files', { botId: bot, root, cardIds: selectedFiles }); await refreshClaims(); notify('{count} selected files claimed together. Updating the Bot’s copy automatically.', { count: selectedFiles.length }); setSelectedFiles([]) }, !bot || !root || selectedFiles.length === 0)),
      h('p', { className: 'kn-muted' }, kt('Scroll the file list; page controls stay below it.')),
      h('div', { className: 'kn-list kn-file-window', ref: fileWindow, role: 'region', 'aria-label': kt('Files on this page'), tabIndex: 0 }, ...(files.items.length ? [] : [h('p', { className: 'kn-empty', key: 'empty' }, kt('No files in this category.'))]), ...files.items.map(item => h('div', { className: 'kn-item', key: item.id }, h('label', { className: 'kn-file-label' }, h('input', { type: 'checkbox', checked: selectedFiles.includes(item.id), disabled: busy || readOnly || !canManage || (selectedFiles.length >= 1000 && !selectedFiles.includes(item.id)), onChange: e => toggleFile(item.id, e.target.checked) }), ' ', item.source.replace(/^markdown:[a-f0-9]+:/, '')), button('View {title}', async () => openCard(item.id), false, { title: item.title })))),
      page('files', 'Files', fileOffset, files.total, 100, setFileOffset)),
    h('section', { ref: sectionRef('bots'), tabIndex: -1 }, h('h3', null, kt('Bot knowledge')),
      h('p', { className: 'kn-muted' }, kt('Claims and completed indexing automatically update a Bot’s local copy. Removed content may remain available until its update succeeds.')),
      h('div', { className: 'kn-inline' }, h('label', null, kt('Bot') + ' ', h('select', { value: bot, disabled: busy || readOnly || !canManage, onChange: e => setBot(e.target.value) }, h('option', { value: '' }, kt('Select Bot')), ...(roster?.bots ?? []).map(item => h('option', { key: item.id, value: item.id }, item.name ?? item.id)))),
      button('Sync selected Bot', async () => { const result = await call('sync', { botId: bot }); await refreshClaims(); notify('Sync complete: {cards} cards, {chunks} chunks{limit}.', { cards: result.cards, chunks: result.chunks, limit: () => result.truncated ? kt(' (claim limit reached)') : '' }) }, !bot)),
      claims.autoSync?.state && claims.autoSync.state !== 'idle' ? h('p', { role: claims.autoSync.state.startsWith('error:') ? 'alert' : 'status', className: claims.autoSync.state.startsWith('error:') ? 'bt-error' : 'kn-muted' }, claims.autoSync.state.startsWith('error:') ? kt('Automatic Bot update failed: {error}. Removed content may still be available. Use Sync selected Bot to retry.', { error: knowledgeError(claims.autoSync.state.slice(6)) }) : claims.autoSync.state === 'complete' ? kt('Bot copy updated{limit}.', { limit: claims.autoSync.lastSync?.truncated ? kt(' (claim limit reached)') : '' }) : kt('Updating Bot copy…')) : null,
      h('div', { className: 'kn-list' }, ...claims.claims.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, kt('{label} · {cards} cards · {status}', { label: item.label, cards: item.cards, status: item.synced ? kt('synced {date}', { date: new Date(item.synced).toLocaleString(dateLocale()) }) : kt('not yet synced') })), button('Remove claim', async () => { await call('unclaim', { botId: bot, id: item.id }); await refreshClaims(); notify('Claim removed. Updating the Bot’s copy automatically.') })))),
      ),
    h('section', { ref: sectionRef('search'), tabIndex: -1 }, h('h3', null, kt('Search knowledge')), h('p', { className: 'kn-muted' }, kt('Keyword search of document and lesson text (up to 50 results).')),
      h('div', { className: 'kn-row' }, h('input', { value: query, maxLength: 1000, placeholder: kt('Search text'), 'aria-label': kt('Search knowledge text'), onChange: e => setQuery(e.target.value), onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing && !busy && !readOnly && query.trim()) { e.preventDefault(); void run(search) } } }), button('Search', search, !query.trim())),
      results ? h('div', { className: 'kn-list' }, h('p', null, kt('{count} results{limit}', { count: results.length, limit: results.length === 50 ? kt(' (limit reached)') : '' })), ...results.map(item => h('div', { className: 'kn-item', key: item.id }, h('span', null, item.title), button('View {title}', async () => openCard(item.id), false, { title: item.title })))) : null),
    h('section', { ref: sectionRef('lessons'), tabIndex: -1 }, h('h3', null, kt('Reviewed lessons')), h('p', { className: 'kn-muted' }, kt('SQLite-only lessons appear here. Approved Markdown files appear in the imported folder browser.')),
      indexing('lessons', lessonIndexStatus, setLessonIndexStatus),
      lessons.total === 0 ? h('p', { className: 'kn-empty' }, kt('No reviewed lessons yet.')) : null,
      ...lessons.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, item.title), button('View {title}', async () => openCard(item.id), false, { title: item.title }))), page('lessons', 'Reviewed lessons', lessonOffset, lessons.total, 100, setLessonOffset)),
    card ? h('section', { 'aria-label': kt('Selected knowledge') }, h('h3', null, card.title), h('p', { className: 'kn-muted' }, card.source), h('div', { className: 'kn-text' }, card.text), button('Claim this item', async () => { await call('claim', { botId: bot, cardId: card.id }); await refreshClaims(); notify('Item claimed. Updating the Bot’s copy automatically.') }, !bot)) : null,
    h('section', { ref: sectionRef('proposals'), tabIndex: -1 }, h('h3', null, kt('Pending proposals ({count})', { count: drafts.total })),
      drafts.total === 0 ? h('p', { className: 'kn-empty' }, kt('No proposals waiting for review.')) : null,
      ...drafts.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('div', { className: 'kn-proposal-meta' }, h('strong', null, item.title), h('span', null, `${item.bot_id} · ${item.source}`)), button('Review', async () => { setDraft({ ...item }); setTags(''); setPublishMode(item.target_mode || 'note'); setMarkdownPath(item.target_path || ''); setMarkdownPreview(null) }, false, { title: item.title }, { ariaLabel: 'Review {title}' }))), page('drafts', 'Pending proposals', draftOffset, drafts.total, 25, setDraftOffset),
      draft ? h('div', { className: 'kn-review', role: 'region', 'aria-label': kt('Review proposal'), tabIndex: -1, ref: reviewRef },
        h('h4', null, kt('Review proposal')),
        h('label', null, kt('Title') + ' ', h('input', { value: draft.title, maxLength: 200, onChange: e => setDraft({ ...draft, title: e.target.value }) })),
        h('label', null, kt('Proposed content (complete file for Markdown)') + ' ', h('textarea', { value: draft.text, maxLength: 20000, onChange: e => setDraft({ ...draft, text: e.target.value }) })),
        h('label', null, kt('Publication') + ' ', h('select', { value: publishMode, onChange: e => { setPublishMode(e.target.value); setMarkdownPreview(null) } },
          h('option', { value: 'note' }, kt('SQLite lesson only')), h('option', { value: 'create' }, kt('Create Markdown file')), h('option', { value: 'update' }, kt('Replace existing Markdown file')))),
        publishMode === 'note' ? h('label', null, kt('Tags (comma-separated)') + ' ', h('input', { value: tags, onChange: e => setTags(e.target.value) })) : h('div', { className: 'kn-list' },
          h('p', { className: 'kn-muted' }, kt('Uses the selected imported folder above. New path folders become categories. Replacement uses the entire proposed content. Existing category claims may include the result.')),
          h('p', null, kt('Target folder: {path}', { path: roots.find(item => item.id === root)?.path ?? kt('Select an imported folder above') })),
          h('label', null, kt('Relative Markdown path') + ' ', h('input', { value: markdownPath, maxLength: 1000, placeholder: 'category/lesson.md', onChange: e => { setMarkdownPath(e.target.value); setMarkdownPreview(null) } })),
          card?.source?.startsWith(`markdown:${root}:`) ? button('Use selected file as target', async () => { setMarkdownPath(card.source.slice(`markdown:${root}:`.length)); setPublishMode('update'); setMarkdownPreview(null) }) : null,
          button('Review target file', async () => setMarkdownPreview(await call('preview-markdown', { id: draft.id, root, path: markdownPath, mode: publishMode })), !root || !markdownPath),
          markdownPreview ? h('div', { className: 'kn-list kn-preview' }, h('p', { role: 'status' }, kt('{action}: {path}', { action: kt(publishMode === 'create' ? 'Create' : 'Replace'), path: markdownPreview.path })),
            markdownPreview.recovery ? h('p', null, kt('This file was already written during an interrupted publication. Retry unchanged to finish indexing.')) : publishMode === 'update' ? h('div', null, h('strong', null, kt('Current file contents')), h('pre', { className: 'kn-text', tabIndex: 0, 'aria-label': kt('Current Markdown file contents') }, markdownPreview.text)) : h('p', null, kt('The file does not currently exist.'))) : null),
        h('div', { className: 'kn-row' },
          publishMode === 'note' ? button('Approve and publish', async () => { const result = await call('approve', { id: draft.id, title: draft.title, text: draft.text, tags: tags.split(',').map(s => s.trim()).filter(Boolean) }); if (result.index) setLessonIndexStatus(result.index); setDraft(null); await Promise.all([refreshDrafts(), refreshLessons()]); result.indexError ? notify('Lesson published, but indexing could not start: {error}. Retry in Reviewed lessons.', { error: () => knowledgeError(result.indexError) }) : notify('Lesson published. Claim it to share with a Bot; check Reviewed lessons for indexing status.') }, !draft.title.trim() || !draft.text.trim(), undefined, { tone: 'primary' }) :
            button('Approve and write Markdown', async () => { const result = await call('approve-markdown', { id: draft.id, root: markdownPreview.root, path: markdownPreview.path, mode: markdownPreview.mode, text: draft.text, digest: markdownPreview.digest }); setDraft(null); setMarkdownPreview(null); if (result.index) setIndexStatus(result.index); await Promise.all([refreshDrafts(), refreshLessons(), refreshRoots()]); setFolders(await call('folders', { root })); if (category && root) setFiles(await call('files', { root, category, offset: fileOffset })); notify('Markdown published: {path}.{index}{sync}', { path: result.path, index: () => result.indexError ? ' ' + kt('Indexing could not start: {error}. Retry above.', { error: knowledgeError(result.indexError) }) : '', sync: () => result.syncError ? ' ' + kt('Automatic Bot update failed: {error}. Use Sync selected Bot to retry.', { error: knowledgeError(result.syncError) }) : '' }) }, !root || !markdownPreview || markdownPreview.root !== root || markdownPreview.path !== markdownPath || markdownPreview.mode !== publishMode || !draft.text.trim(), undefined, { tone: 'primary' }),
          button('Reject', async () => { await call('reject', { id: draft.id }); setDraft(null); setMarkdownPreview(null); await refreshDrafts(); notify('Proposal rejected.') }, false, undefined, { tone: 'danger' }), button('Cancel', async () => { setDraft(null); setMarkdownPreview(null) }))) : null))
}
