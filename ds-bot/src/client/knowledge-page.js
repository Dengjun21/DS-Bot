import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { FolderMenu } from './folder-menu.js'

const lastPageOffset = (total, size) => total > 0 ? Math.floor((total - 1) / size) * size : 0

// Owner-only management. Never send these operations through an agent tool.
export function KnowledgePage({ roster, actions }) {
  const [roots, setRoots] = useState([])
  const [folderPath, setFolderPath] = useState('')
  const [root, setRoot] = useState('')
  const [folders, setFolders] = useState([])
  const [category, setCategory] = useState('.')
  const [files, setFiles] = useState({ items: [], total: 0 })
  const [indexStatus, setIndexStatus] = useState(null)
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
  const [tags, setTags] = useState('')
  const [publishMode, setPublishMode] = useState('note')
  const [markdownPath, setMarkdownPath] = useState('')
  const [markdownPreview, setMarkdownPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const readOnly = Boolean(roster?.readOnly)
  const call = actions.knowledge
  const refreshRoots = useCallback(async () => { const list = await call('roots'); setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? '') }, [call])
  const refreshDrafts = useCallback(async () => { const value = await call('drafts', { offset: draftOffset }); setDrafts(value); if (draftOffset > 0 && draftOffset >= value.total) setDraftOffset(lastPageOffset(value.total, 25)) }, [call, draftOffset])
  const refreshLessons = useCallback(async () => { const value = await call('lessons', { offset: lessonOffset }); setLessons(value); if (lessonOffset > 0 && lessonOffset >= value.total) setLessonOffset(lastPageOffset(value.total, 100)) }, [call, lessonOffset])
  const refreshClaims = useCallback(async () => { const request = ++claimsGeneration.current; if (!bot) { setClaims({ claims: [] }); return } try { const value = await call('claims', { botId: bot }); if (request === claimsGeneration.current) setClaims(value) } catch (error) { if (request === claimsGeneration.current) throw error } }, [call, bot])
  useEffect(() => { let live = true; Promise.all([call('roots'), call('drafts', { offset: draftOffset }), call('lessons', { offset: lessonOffset })]).then(([list, pending, notes]) => { if (!live) return; setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? ''); setDrafts(pending); setLessons(notes); if (draftOffset > 0 && draftOffset >= pending.total) setDraftOffset(lastPageOffset(pending.total, 25)); if (lessonOffset > 0 && lessonOffset >= notes.total) setLessonOffset(lastPageOffset(notes.total, 100)) }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, draftOffset, lessonOffset])
  useEffect(() => { let live = true; setFolders([]); setFiles({ items: [], total: 0 }); setCard(null); if (root) call('folders', { root }).then(list => { if (live) { setFolders(list); setCategory(current => list.some(row => row.category === current) ? current : list[0]?.category ?? '.') } }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root])
  useEffect(() => { if (fileWindow.current) fileWindow.current.scrollTop = 0 }, [root, category, fileOffset])
  useEffect(() => { let live = true; setFiles({ items: [], total: 0 }); setCard(null); if (root && folders.some(row => row.category === category)) call('files', { root, category, offset: fileOffset }).then(value => { if (live) { setFiles(value); if (fileOffset > 0 && fileOffset >= value.total) setFileOffset(lastPageOffset(value.total, 100)) } }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root, category, fileOffset, folders])
  useEffect(() => { let live = true; setIndexStatus(null); if (!root) return () => { live = false }; const refresh = () => call('index-status', { root }).then(value => { if (live && value?.state) setIndexStatus(value) }).catch(() => {}); void refresh(); const timer = setInterval(refresh, 2000); return () => { live = false; clearInterval(timer) } }, [call, root])
  useEffect(() => { let live = true; const refresh = () => call('index-status', { root: 'lessons' }).then(value => { if (live && value?.state) setLessonIndexStatus(value) }).catch(() => {}); void refresh(); const timer = setInterval(refresh, 2000); return () => { live = false; clearInterval(timer) } }, [call])
  useEffect(() => { let live = true; const refresh = () => { void refreshClaims().catch(e => { if (live) setError(e.message) }) }; refresh(); const timer = bot ? setInterval(refresh, 2000) : null; return () => { live = false; claimsGeneration.current++; if (timer) clearInterval(timer) } }, [bot, refreshClaims])
  useEffect(() => { let live = true; if (bot && indexStatus?.state === 'complete' && indexStatus.lastSync?.at) void refreshClaims().catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [bot, indexStatus?.state, indexStatus?.lastSync?.at, refreshClaims])
  useEffect(() => { let live = true; if (bot && lessonIndexStatus?.state === 'complete' && lessonIndexStatus.lastSync?.at) void refreshClaims().catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [bot, lessonIndexStatus?.state, lessonIndexStatus?.lastSync?.at, refreshClaims])
  const run = async (fn) => { setBusy(true); setError(''); setNotice(''); try { await fn() } catch (e) { setError(e?.message ?? String(e)) } finally { setBusy(false) } }
  const button = (label, fn, disabled = false) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly || disabled, onClick: () => void run(fn) }, label)
  const indexing = (id, value, setValue) => {
    if (!value) return null
    const isLesson = id === 'lessons'
    const label = isLesson ? 'Lesson indexing' : 'Semantic indexing'
    const state = value.state
    const message = state === 'disabled' ? `${label} is disabled.` : `${label}: ${state.startsWith('error:') ? 'failed — ' + state.slice(6) : state} · ${value.embedded} / ${value.total} chunks indexed.${state === 'complete' && value.lastSync ? ` Automatically synced ${value.lastSync.bots} ${value.lastSync.bots === 1 ? 'Bot' : 'Bots'}${value.lastSync.truncated ? ' (claim limit reached)' : ''}.` : state === 'complete' ? ' No automatic sync recorded for this completed index.' : ' Matching Bots sync automatically after indexing.'}`
    return h('div', { className: 'kn-index-status', role: 'status', 'aria-label': label }, message,
      state !== 'disabled' && !readOnly ? h('div', { className: 'kn-row' },
        ['running', 'queued', 'syncing'].includes(state) ? button(isLesson ? 'Pause lesson indexing / sync' : 'Pause indexing / sync', async () => setValue(await call('index-pause', { root: id }))) :
          value.pending || state === 'paused' || state.startsWith('error:') ? button(isLesson ? 'Start / resume lesson indexing' : 'Start / resume indexing', async () => setValue(await call('index-resume', { root: id }))) : null) : null)
  }
  const openCard = async id => setCard(await call('card', { id }))
  const importFolder = async path => {
    setNotice('Importing folder…')
    const result = await call('import', { path })
    await refreshRoots()
    setRoot(result.rootId)
    setIndexStatus(result.index ?? null)
    setCategory('.')
    setFileOffset(0)
    clearPageInput('files')
    setSelectedFiles([])
    setFolders(await call('folders', { root: result.rootId }))
    setNotice(`Imported ${result.files} files; ${result.created} new, ${result.updated} updated, ${result.missing.length} missing, ${result.skippedLinks} links skipped.${result.missing.length ? ` Missing: ${result.missing.slice(0, 10).map(item => item.path).join(', ')}${result.missing.length > 10 ? ' …' : ''}` : ''}`)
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
    const pages = Math.max(1, Math.ceil(total / size))
    const current = Math.min(pages, Math.floor(offset / size) + 1)
    const numbers = [...new Set([1, current - 1, current, current + 1, pages])].filter(number => number >= 1 && number <= pages).sort((a, b) => a - b)
    const move = number => { clearPageInput(key); set((number - 1) * size) }
    const jump = () => {
      const raw = (pageInputs[key] ?? '').trim()
      const number = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number < 1 || number > pages) {
        setPageErrors(currentErrors => ({ ...currentErrors, [key]: `Enter a page from 1 to ${pages}.` }))
        return
      }
      move(number)
    }
    const disabled = busy || readOnly || total === 0
    const choices = []
    for (const [index, number] of numbers.entries()) {
      if (index > 0 && number - numbers[index - 1] > 1) choices.push(h('span', { key: `gap-${number}`, 'aria-hidden': true }, '…'))
      choices.push(h('button', { key: number, type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || number === current, 'aria-current': number === current ? 'page' : undefined, 'aria-label': `${label} page ${number}`, onClick: () => move(number) }, String(number)))
    }
    return h('nav', { className: 'kn-pager', 'aria-label': `${label} pages` },
      h('div', { className: 'kn-row' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || current <= 1, onClick: () => move(current - 1) }, 'Previous'),
        ...choices,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || current >= pages, onClick: () => move(current + 1) }, 'Next'),
        h('span', null, `${total ? offset + 1 : 0}–${Math.min(offset + size, total)} of ${total}`)),
      h('div', { className: 'kn-row' }, h('span', null, `Page ${total ? current : 0} of ${total ? pages : 0}`),
        h('input', { className: 'kn-page-number', type: 'text', inputMode: 'numeric', pattern: '[0-9]*', maxLength: 16, placeholder: 'Page', value: pageInputs[key] ?? '', disabled, 'aria-label': `${label} page number`, 'aria-invalid': Boolean(pageErrors[key]) || undefined, onChange: e => { const value = e.target.value; setPageInputs(previous => ({ ...previous, [key]: value })); setPageErrors(previous => ({ ...previous, [key]: '' })) }, onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); jump() } } }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, 'aria-label': `Go to ${label.toLowerCase()} page`, onClick: jump }, 'Go')),
      pageErrors[key] ? h('span', { className: 'bt-error', role: 'alert' }, pageErrors[key]) : null)
  }
  return h('div', { className: 'kn-page', 'aria-busy': busy || undefined },
    h('style', null, '.kn-page{display:grid;gap:20px}.kn-page section{display:grid;gap:9px;padding-bottom:18px;border-bottom:1px solid var(--bt-line,#ddd)}.kn-page h3,.kn-page p{margin:0}.kn-page select,.kn-page input,.kn-page textarea{max-width:100%;padding:8px;color:inherit;background:var(--bt-bg,#fff);border:1px solid var(--bt-line,#aaa);border-radius:6px}.kn-page textarea{width:100%;min-height:130px;box-sizing:border-box}.kn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kn-list{display:grid;gap:5px}.kn-file-window{height:clamp(12rem,35vh,22rem);min-height:0;box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;align-content:start;grid-auto-rows:max-content;border:1px solid var(--bt-line,#ddd);border-radius:6px;padding:8px}.kn-item{display:flex;justify-content:space-between;align-items:center;gap:8px;overflow-wrap:anywhere}.kn-text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow:auto}.kn-muted{opacity:.75;font-size:.9em}.kn-pager{display:grid;gap:6px}.kn-page .kn-page-number{width:5em;box-sizing:border-box}'),
    h('h2', null, 'Knowledge library'),
    h('p', { className: 'kn-muted' }, 'Your imported knowledge and reviewed lessons are separate from each Bot’s personal memory. Claim changes and finished indexing automatically update affected Bots.'),
    readOnly ? h('p', { role: 'status' }, 'Knowledge management is unavailable while DS Bot is read-only.') : null,
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    h('section', null, h('h3', null, 'Import and browse'),
      h('p', { className: 'kn-muted' }, 'Choosing a folder imports Markdown recursively into the local library without changing the source files. Reimport to pick up changes; missing files are reported, not removed.'),
      h('label', null, 'Folder path ', h('input', { value: folderPath, maxLength: 4096, disabled: busy || readOnly, onChange: e => setFolderPath(e.target.value), placeholder: 'Absolute path on this computer' })),
      h('div', { className: 'kn-row' }, h(FolderMenu, { value: folderPath, standalone: true, actions, run: promise => run(() => promise), onPick: pickFolder, disabled: busy || readOnly }), button('Import / reimport folder', () => importFolder(folderPath), !folderPath.trim())),
      h('label', null, 'Imported folder ', h('select', { value: root, disabled: busy || readOnly, onChange: e => { setRoot(e.target.value); setMarkdownPreview(null); setCategory('.'); setFileOffset(0); clearPageInput('files'); setSelectedFiles([]) } }, h('option', { value: '' }, 'Select folder'), ...roots.map(row => h('option', { key: row.id, value: row.id }, row.path)))),
      indexing(root, indexStatus, setIndexStatus),
      h('label', null, 'Category ', h('select', { value: category, onChange: e => { setCategory(e.target.value); setFileOffset(0); clearPageInput('files') }, disabled: busy || readOnly || !root }, ...folders.map(row => h('option', { key: row.category, value: row.category }, `${row.category} (${row.files})`)))),
      button('Claim this category for selected Bot', async () => { await call('claim', { botId: bot, root, category }); await refreshClaims(); setNotice('Category claimed. Updating the Bot’s copy automatically.') }, !bot || !root || folders.length === 0),
      h('p', { className: 'kn-muted' }, `${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} selected across this folder (up to 1000). Selection is kept when changing categories or pages; a batch is one claim.`),
      h('div', { className: 'kn-row' },
        button('Select all files on this page', async () => { const next = [...new Set([...selectedFiles, ...files.items.map(item => item.id)])]; if (next.length > 1000) throw new Error('At most 1000 files can be selected.'); setSelectedFiles(next) }, files.items.length === 0),
        button('Clear selection', async () => setSelectedFiles([]), selectedFiles.length === 0),
        button('Claim selected files for selected Bot', async () => { await call('claim-files', { botId: bot, root, cardIds: selectedFiles }); await refreshClaims(); setNotice(`${selectedFiles.length} selected files claimed together. Updating the Bot’s copy automatically.`); setSelectedFiles([]) }, !bot || !root || selectedFiles.length === 0)),
      h('p', { className: 'kn-muted' }, 'Scroll the file list; page controls stay below it.'),
      h('div', { className: 'kn-list kn-file-window', ref: fileWindow, role: 'region', 'aria-label': 'Files on this page', tabIndex: 0 }, ...files.items.map(item => h('div', { className: 'kn-item', key: item.id }, h('label', null, h('input', { type: 'checkbox', checked: selectedFiles.includes(item.id), disabled: busy || readOnly || (selectedFiles.length >= 1000 && !selectedFiles.includes(item.id)), onChange: e => toggleFile(item.id, e.target.checked) }), ' ', item.source.replace(/^markdown:[a-f0-9]+:/, '')), button(`View ${item.title}`, async () => openCard(item.id))))),
      page('files', 'Files', fileOffset, files.total, 100, setFileOffset)),
    h('section', null, h('h3', null, 'Bot knowledge'),
      h('label', null, 'Bot ', h('select', { value: bot, disabled: busy || readOnly, onChange: e => setBot(e.target.value) }, h('option', { value: '' }, 'Select Bot'), ...(roster?.bots ?? []).map(item => h('option', { key: item.id, value: item.id }, item.name ?? item.id)))),
      button('Sync selected Bot', async () => { const result = await call('sync', { botId: bot }); await refreshClaims(); setNotice(`Sync complete: ${result.cards} cards, ${result.chunks} chunks${result.truncated ? ' (claim limit reached)' : ''}.`) }, !bot),
      h('p', { className: 'kn-muted' }, 'Claims and completed indexing automatically update a Bot’s local copy. Removed content may remain available until its update succeeds.'),
      claims.autoSync?.state && claims.autoSync.state !== 'idle' ? h('p', { role: claims.autoSync.state.startsWith('error:') ? 'alert' : 'status', className: claims.autoSync.state.startsWith('error:') ? 'bt-error' : 'kn-muted' }, claims.autoSync.state.startsWith('error:') ? `Automatic Bot update failed: ${claims.autoSync.state.slice(6)}. Removed content may still be available. Use Sync selected Bot to retry.` : claims.autoSync.state === 'complete' ? `Bot copy updated${claims.autoSync.lastSync?.truncated ? ' (claim limit reached)' : ''}.` : 'Updating Bot copy…') : null,
      h('div', { className: 'kn-list' }, ...claims.claims.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, `${item.label} · ${item.cards} cards · ${item.synced ? `synced ${new Date(item.synced).toLocaleString()}` : 'not yet synced'}`), button('Remove claim', async () => { await call('unclaim', { botId: bot, id: item.id }); await refreshClaims(); setNotice('Claim removed. Updating the Bot’s copy automatically.') })))),
      ),
    h('section', null, h('h3', null, 'Search knowledge'), h('p', { className: 'kn-muted' }, 'Keyword search of document and lesson text (up to 50 results).'),
      h('div', { className: 'kn-row' }, h('input', { value: query, maxLength: 1000, placeholder: 'Search text', 'aria-label': 'Search knowledge text', onChange: e => setQuery(e.target.value) }), button('Search', async () => setResults(await call('search', { query })), !query.trim())),
      results ? h('div', { className: 'kn-list' }, h('p', null, `${results.length} results${results.length === 50 ? ' (limit reached)' : ''}`), ...results.map(item => h('div', { className: 'kn-item', key: item.id }, h('span', null, item.title), button(`View ${item.title}`, async () => openCard(item.id))))) : null),
    h('section', null, h('h3', null, 'Reviewed lessons'), h('p', { className: 'kn-muted' }, 'SQLite-only lessons appear here. Approved Markdown files appear in the imported folder browser.'),
      indexing('lessons', lessonIndexStatus, setLessonIndexStatus),
      ...lessons.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, item.title), button(`View ${item.title}`, async () => openCard(item.id)))), page('lessons', 'Reviewed lessons', lessonOffset, lessons.total, 100, setLessonOffset)),
    card ? h('section', { 'aria-label': 'Selected knowledge' }, h('h3', null, card.title), h('p', { className: 'kn-muted' }, card.source), h('div', { className: 'kn-text' }, card.text), button('Claim this item', async () => { await call('claim', { botId: bot, cardId: card.id }); await refreshClaims(); setNotice('Item claimed. Updating the Bot’s copy automatically.') }, !bot)) : null,
    h('section', null, h('h3', null, `Pending proposals (${drafts.total})`),
      ...drafts.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, `${item.title} · ${item.bot_id} · ${item.source}`), button('Review', async () => { setDraft({ ...item }); setTags(''); setPublishMode(item.target_mode || 'note'); setMarkdownPath(item.target_path || ''); setMarkdownPreview(null) }))), page('drafts', 'Pending proposals', draftOffset, drafts.total, 25, setDraftOffset),
      draft ? h('div', { className: 'kn-list' },
        h('label', null, 'Title ', h('input', { value: draft.title, maxLength: 200, onChange: e => setDraft({ ...draft, title: e.target.value }) })),
        h('label', null, 'Proposed content (complete file for Markdown) ', h('textarea', { value: draft.text, maxLength: 20000, onChange: e => setDraft({ ...draft, text: e.target.value }) })),
        h('label', null, 'Publication ', h('select', { value: publishMode, onChange: e => { setPublishMode(e.target.value); setMarkdownPreview(null) } },
          h('option', { value: 'note' }, 'SQLite lesson only'), h('option', { value: 'create' }, 'Create Markdown file'), h('option', { value: 'update' }, 'Replace existing Markdown file'))),
        publishMode === 'note' ? h('label', null, 'Tags (comma-separated) ', h('input', { value: tags, onChange: e => setTags(e.target.value) })) : h('div', { className: 'kn-list' },
          h('p', { className: 'kn-muted' }, 'Uses the selected imported folder above. New path folders become categories. Replacement uses the entire proposed content. Existing category claims may include the result.'),
          h('p', null, `Target folder: ${roots.find(item => item.id === root)?.path ?? 'Select an imported folder above'}`),
          h('label', null, 'Relative Markdown path ', h('input', { value: markdownPath, maxLength: 1000, placeholder: 'category/lesson.md', onChange: e => { setMarkdownPath(e.target.value); setMarkdownPreview(null) } })),
          card?.source?.startsWith(`markdown:${root}:`) ? button('Use selected file as target', async () => { setMarkdownPath(card.source.slice(`markdown:${root}:`.length)); setPublishMode('update'); setMarkdownPreview(null) }) : null,
          button('Review target file', async () => setMarkdownPreview(await call('preview-markdown', { id: draft.id, root, path: markdownPath, mode: publishMode })), !root || !markdownPath),
          markdownPreview ? h('div', { className: 'kn-list' }, h('p', { role: 'status' }, `${publishMode === 'create' ? 'Create' : 'Replace'}: ${markdownPreview.path}`),
            markdownPreview.recovery ? h('p', null, 'This file was already written during an interrupted publication. Retry unchanged to finish indexing.') : publishMode === 'update' ? h('div', null, h('strong', null, 'Current file contents'), h('pre', { className: 'kn-text', tabIndex: 0, 'aria-label': 'Current Markdown file contents' }, markdownPreview.text)) : h('p', null, 'The file does not currently exist.')) : null),
        h('div', { className: 'kn-row' },
          publishMode === 'note' ? button('Approve and publish', async () => { const result = await call('approve', { id: draft.id, title: draft.title, text: draft.text, tags: tags.split(',').map(s => s.trim()).filter(Boolean) }); if (result.index) setLessonIndexStatus(result.index); setDraft(null); await Promise.all([refreshDrafts(), refreshLessons()]); setNotice(result.indexError ? `Lesson published, but indexing could not start: ${result.indexError}. Retry in Reviewed lessons.` : 'Lesson published. Claim it to share with a Bot; check Reviewed lessons for indexing status.') }, !draft.title.trim() || !draft.text.trim()) :
            button('Approve and write Markdown', async () => { const result = await call('approve-markdown', { id: draft.id, root: markdownPreview.root, path: markdownPreview.path, mode: markdownPreview.mode, text: draft.text, digest: markdownPreview.digest }); setDraft(null); setMarkdownPreview(null); if (result.index) setIndexStatus(result.index); await Promise.all([refreshDrafts(), refreshLessons(), refreshRoots()]); setFolders(await call('folders', { root })); if (category && root) setFiles(await call('files', { root, category, offset: fileOffset })); setNotice(`Markdown published: ${result.path}.${result.indexError ? ` Indexing could not start: ${result.indexError}. Retry above.` : ''}${result.syncError ? ` Automatic Bot update failed: ${result.syncError}. Use Sync selected Bot to retry.` : ''}`) }, !root || !markdownPreview || markdownPreview.root !== root || markdownPreview.path !== markdownPath || markdownPreview.mode !== publishMode || !draft.text.trim()),
          button('Reject', async () => { await call('reject', { id: draft.id }); setDraft(null); setMarkdownPreview(null); await refreshDrafts(); setNotice('Proposal rejected.') }), button('Cancel', async () => { setDraft(null); setMarkdownPreview(null) }))) : null))
}
