import { createElement as h, useCallback, useEffect, useState } from 'react'
import { FolderMenu } from './folder-menu.js'

// Owner-only management. Never send these operations through an agent tool.
export function KnowledgePage({ roster, actions }) {
  const [roots, setRoots] = useState([])
  const [folderPath, setFolderPath] = useState('')
  const [root, setRoot] = useState('')
  const [folders, setFolders] = useState([])
  const [category, setCategory] = useState('.')
  const [files, setFiles] = useState({ items: [], total: 0 })
  const [selectedFiles, setSelectedFiles] = useState([])
  const [fileOffset, setFileOffset] = useState(0)
  const [card, setCard] = useState(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState(null)
  const [bot, setBot] = useState('')
  const [claims, setClaims] = useState({ claims: [] })
  const [drafts, setDrafts] = useState({ items: [], total: 0 })
  const [draftOffset, setDraftOffset] = useState(0)
  const [lessonOffset, setLessonOffset] = useState(0)
  const [lessons, setLessons] = useState({ items: [], total: 0 })
  const [draft, setDraft] = useState(null)
  const [tags, setTags] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const readOnly = Boolean(roster?.readOnly)
  const call = actions.knowledge
  const refreshRoots = useCallback(async () => { const list = await call('roots'); setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? '') }, [call])
  const refreshDrafts = useCallback(async () => setDrafts(await call('drafts', { offset: draftOffset })), [call, draftOffset])
  const refreshLessons = useCallback(async () => setLessons(await call('lessons', { offset: lessonOffset })), [call, lessonOffset])
  const refreshClaims = useCallback(async () => { if (bot) setClaims(await call('claims', { botId: bot })); else setClaims({ claims: [] }) }, [call, bot])
  useEffect(() => { let live = true; Promise.all([call('roots'), call('drafts', { offset: draftOffset }), call('lessons', { offset: lessonOffset })]).then(([list, pending, notes]) => { if (!live) return; setRoots(list); setRoot(current => list.some(row => row.id === current) ? current : list[0]?.id ?? ''); setDrafts(pending); setLessons(notes) }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, draftOffset, lessonOffset])
  useEffect(() => { let live = true; setFolders([]); setFiles({ items: [], total: 0 }); setCard(null); if (root) call('folders', { root }).then(list => { if (live) { setFolders(list); setCategory(current => list.some(row => row.category === current) ? current : list[0]?.category ?? '.') } }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root])
  useEffect(() => { let live = true; setFiles({ items: [], total: 0 }); setCard(null); if (root && folders.some(row => row.category === category)) call('files', { root, category, offset: fileOffset }).then(value => { if (live) setFiles(value) }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, root, category, fileOffset, folders])
  useEffect(() => { let live = true; if (!bot) { setClaims({ claims: [] }); return () => { live = false } } call('claims', { botId: bot }).then(value => { if (live) setClaims(value) }).catch(e => { if (live) setError(e.message) }); return () => { live = false } }, [call, bot])
  const run = async (fn) => { setBusy(true); setError(''); setNotice(''); try { await fn() } catch (e) { setError(e?.message ?? String(e)) } finally { setBusy(false) } }
  const button = (label, fn, disabled = false) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly || disabled, onClick: () => void run(fn) }, label)
  const openCard = async id => setCard(await call('card', { id }))
  const importFolder = async path => {
    setNotice('Importing folder…')
    const result = await call('import', { path })
    await refreshRoots()
    setRoot(result.rootId)
    setCategory('.')
    setFileOffset(0)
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
  const page = (offset, total, size, set) => h('div', { className: 'kn-row' }, button('Previous', async () => set(Math.max(0, offset - size)), offset === 0), h('span', null, `${total ? offset + 1 : 0}–${Math.min(offset + size, total)} of ${total}`), button('Next', async () => set(offset + size), offset + size >= total))
  return h('div', { className: 'kn-page', 'aria-busy': busy || undefined },
    h('style', null, '.kn-page{display:grid;gap:20px}.kn-page section{display:grid;gap:9px;padding-bottom:18px;border-bottom:1px solid var(--bt-line,#ddd)}.kn-page h3,.kn-page p{margin:0}.kn-page select,.kn-page input,.kn-page textarea{max-width:100%;padding:8px;color:inherit;background:var(--bt-bg,#fff);border:1px solid var(--bt-line,#aaa);border-radius:6px}.kn-page textarea{width:100%;min-height:130px;box-sizing:border-box}.kn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.kn-list{display:grid;gap:5px}.kn-item{display:flex;justify-content:space-between;align-items:center;gap:8px;overflow-wrap:anywhere}.kn-text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow:auto}.kn-muted{opacity:.75;font-size:.9em}'),
    h('h2', null, 'Knowledge library'),
    h('p', { className: 'kn-muted' }, 'Your imported knowledge and reviewed lessons are separate from each Bot’s personal memory. Changes reach a Bot only after sync.'),
    readOnly ? h('p', { role: 'status' }, 'Knowledge management is unavailable while DS Bot is read-only.') : null,
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    h('section', null, h('h3', null, 'Import and browse'),
      h('p', { className: 'kn-muted' }, 'Choosing a folder imports Markdown recursively into the local library without changing the source files. Reimport to pick up changes; missing files are reported, not removed.'),
      h('label', null, 'Folder path ', h('input', { value: folderPath, maxLength: 4096, disabled: busy || readOnly, onChange: e => setFolderPath(e.target.value), placeholder: 'Absolute path on this computer' })),
      h('div', { className: 'kn-row' }, h(FolderMenu, { value: folderPath, standalone: true, actions, run: promise => run(() => promise), onPick: pickFolder, disabled: busy || readOnly }), button('Import / reimport folder', () => importFolder(folderPath), !folderPath.trim())),
      h('label', null, 'Imported folder ', h('select', { value: root, disabled: busy || readOnly, onChange: e => { setRoot(e.target.value); setCategory('.'); setFileOffset(0); setSelectedFiles([]) } }, h('option', { value: '' }, 'Select folder'), ...roots.map(row => h('option', { key: row.id, value: row.id }, row.path)))),
      h('label', null, 'Category ', h('select', { value: category, onChange: e => { setCategory(e.target.value); setFileOffset(0) }, disabled: busy || readOnly || !root }, ...folders.map(row => h('option', { key: row.category, value: row.category }, `${row.category} (${row.files})`)))),
      button('Claim this category for selected Bot', async () => { await call('claim', { botId: bot, root, category }); await refreshClaims(); setNotice('Category claimed. Sync the Bot to update its copy.') }, !bot || !root || folders.length === 0),
      h('p', { className: 'kn-muted' }, `${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} selected across this folder (up to 1000). Selection is kept when changing categories or pages; a batch is one claim.`),
      h('div', { className: 'kn-row' },
        button('Select visible files', async () => { const next = [...new Set([...selectedFiles, ...files.items.map(item => item.id)])]; if (next.length > 1000) throw new Error('At most 1000 files can be selected.'); setSelectedFiles(next) }, files.items.length === 0),
        button('Clear selection', async () => setSelectedFiles([]), selectedFiles.length === 0),
        button('Claim selected files for selected Bot', async () => { await call('claim-files', { botId: bot, root, cardIds: selectedFiles }); await refreshClaims(); setNotice(`${selectedFiles.length} selected files claimed together. Sync the Bot to update its copy.`); setSelectedFiles([]) }, !bot || !root || selectedFiles.length === 0)),
      h('div', { className: 'kn-list' }, ...files.items.map(item => h('div', { className: 'kn-item', key: item.id }, h('label', null, h('input', { type: 'checkbox', checked: selectedFiles.includes(item.id), disabled: busy || readOnly || (selectedFiles.length >= 1000 && !selectedFiles.includes(item.id)), onChange: e => toggleFile(item.id, e.target.checked) }), ' ', item.source.replace(/^markdown:[a-f0-9]+:/, '')), button(`View ${item.title}`, async () => openCard(item.id))))),
      page(fileOffset, files.total, 100, setFileOffset)),
    h('section', null, h('h3', null, 'Bot knowledge'),
      h('label', null, 'Bot ', h('select', { value: bot, disabled: busy || readOnly, onChange: e => setBot(e.target.value) }, h('option', { value: '' }, 'Select Bot'), ...(roster?.bots ?? []).map(item => h('option', { key: item.id, value: item.id }, item.name ?? item.id)))),
      button('Sync selected Bot', async () => { const result = await call('sync', { botId: bot }); await refreshClaims(); setNotice(`Sync complete: ${result.cards} cards, ${result.chunks} chunks${result.truncated ? ' (claim limit reached)' : ''}.`) }, !bot),
      h('p', { className: 'kn-muted' }, 'A claim selects content; sync materializes a local copy. Removing a claim takes effect after another sync.'),
      h('div', { className: 'kn-list' }, ...claims.claims.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, `${item.label} · ${item.cards} cards · ${item.synced ? `synced ${new Date(item.synced).toLocaleString()}` : 'not yet synced'}`), button('Remove claim', async () => { await call('unclaim', { botId: bot, id: item.id }); await refreshClaims(); setNotice('Claim removed. Sync to update the Bot copy.') })))),
      ),
    h('section', null, h('h3', null, 'Search knowledge'), h('p', { className: 'kn-muted' }, 'Keyword search of document and lesson text (up to 50 results).'),
      h('div', { className: 'kn-row' }, h('input', { value: query, maxLength: 1000, placeholder: 'Search text', 'aria-label': 'Search knowledge text', onChange: e => setQuery(e.target.value) }), button('Search', async () => setResults(await call('search', { query })), !query.trim())),
      results ? h('div', { className: 'kn-list' }, h('p', null, `${results.length} results${results.length === 50 ? ' (limit reached)' : ''}`), ...results.map(item => h('div', { className: 'kn-item', key: item.id }, h('span', null, item.title), button(`View ${item.title}`, async () => openCard(item.id))))) : null),
    h('section', null, h('h3', null, 'Reviewed lessons'), h('p', { className: 'kn-muted' }, 'Approved lessons live in the local knowledge store; they are not written back to Markdown files.'),
      ...lessons.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, item.title), button(`View ${item.title}`, async () => openCard(item.id)))), page(lessonOffset, lessons.total, 100, setLessonOffset)),
    card ? h('section', { 'aria-label': 'Selected knowledge' }, h('h3', null, card.title), h('p', { className: 'kn-muted' }, card.source), h('div', { className: 'kn-text' }, card.text), button('Claim this item', async () => { await call('claim', { botId: bot, cardId: card.id }); await refreshClaims(); setNotice('Item claimed. Sync the Bot to update its copy.') }, !bot)) : null,
    h('section', null, h('h3', null, `Pending proposals (${drafts.total})`),
      ...drafts.items.map(item => h('div', { key: item.id, className: 'kn-item' }, h('span', null, `${item.title} · ${item.bot_id} · ${item.source}`), button('Review', async () => { setDraft({ ...item }); setTags('') }))), page(draftOffset, drafts.total, 25, setDraftOffset),
      draft ? h('div', { className: 'kn-list' }, h('label', null, 'Title ', h('input', { value: draft.title, maxLength: 200, onChange: e => setDraft({ ...draft, title: e.target.value }) })), h('label', null, 'Lesson ', h('textarea', { value: draft.text, maxLength: 20000, onChange: e => setDraft({ ...draft, text: e.target.value }) })), h('label', null, 'Tags (comma-separated) ', h('input', { value: tags, onChange: e => setTags(e.target.value) })), h('div', { className: 'kn-row' }, button('Approve and publish', async () => { await call('approve', { id: draft.id, title: draft.title, text: draft.text, tags: tags.split(',').map(s => s.trim()).filter(Boolean) }); setDraft(null); await Promise.all([refreshDrafts(), refreshLessons()]); setNotice('Lesson published to the local store. Claim and sync it to share with a Bot.') }, !draft.title.trim() || !draft.text.trim()), button('Reject', async () => { await call('reject', { id: draft.id }); setDraft(null); await refreshDrafts(); setNotice('Proposal rejected.') }), button('Cancel', async () => setDraft(null)))) : null))
}
