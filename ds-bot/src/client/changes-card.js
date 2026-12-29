// A group opens the Bot's conversation and its recorded turn in DSH's review tab.
import { createElement as h, useEffect, useState } from 'react'
import { DiffIcon } from './icons.js'
import { t } from './i18n.js'

// The names a row shows before it counts the rest. Three fits one line at the width a
// group bubble has, even in the flat layout.
const NAMES = 3

export function ChangesCard({ changes, actions }) {
  const hasChanges = changes !== null && typeof changes === 'object'
    && Array.isArray(changes.files) && changes.files.length > 0
  const sessionId = hasChanges ? changes.sessionId : undefined
  const seq = hasChanges ? changes.seq : undefined
  const cardKey = hasChanges ? `${sessionId ?? ''}:${seq ?? ''}` : ''
  const checkChanges = actions?.checkChanges
  const [unavailableKey, setUnavailableKey] = useState(null)
  const unavailable = unavailableKey === cardKey
  useEffect(() => {
    if (!hasChanges || typeof checkChanges !== 'function') return
    let current = true
    Promise.resolve(checkChanges(changes)).then(available => {
      if (current && available === false) setUnavailableKey(cardKey)
    }).catch(() => {})
    return () => { current = false }
  }, [checkChanges, hasChanges, sessionId, seq])
  if (!hasChanges) return null
  const files = changes.files

  const total = Number.isInteger(changes.total) ? changes.total : files.length
  const added = Number.isInteger(changes.added) ? changes.added : 0
  const deleted = Number.isInteger(changes.deleted) ? changes.deleted : 0
  const shown = files.slice(0, NAMES)
  const rest = total - shown.length
  const content = [
    h('span', { className: 'bt-changes-head' },
      h('span', { className: 'bt-changes-ico', 'aria-hidden': true }, h(DiffIcon)),
      h('span', { className: 'bt-changes-label' }, t(total === 1 ? '{count} file changed' : '{count} files changed', { count: total })),
      added > 0 ? h('span', { className: 'bt-changes-add' }, `+${added}`) : null,
      deleted > 0 ? h('span', { className: 'bt-changes-del' }, `−${deleted}`) : null),
    h('span', { className: 'bt-changes-files' },
      shown.map((file, index) => h('span', { key: index, className: 'bt-changes-file' }, file.path)),
      rest > 0 ? h('span', { className: 'bt-changes-file bt-changes-more' }, t('and {count} more', { count: rest })) : null),
  ]
  if (unavailable) {
    return h('div', {
      className: 'bt-changes bt-changes-unavailable',
      'data-bt-changes': '',
      role: 'note',
      'aria-label': t('These changes are no longer available'),
    }, ...content,
    h('span', { className: 'bt-changes-status' }, t('These changes are no longer available')))
  }
  return h('button', {
    type: 'button',
    className: 'bt-changes',
    'data-bt-changes': '',
    title: t('Review these changes'),
    onClick: async () => {
      try {
        const result = await actions?.openChanges?.(changes)
        if (result === 'unavailable' || result === false) setUnavailableKey(cardKey)
      } catch { /* a failed request leaves the card available to retry */ }
    },
  }, ...content)
}

export const CHANGES_CSS = `
.bt-changes{display:flex;flex-direction:column;gap:4px;width:max-content;max-width:min(560px,100%);box-sizing:border-box;margin:6px 0 0 30px;padding:7px 10px;border:1px solid var(--bt-line-2);border-radius:10px;background:var(--bt-card);color:var(--bt-ink);font-size:12px;line-height:17px;text-align:left;cursor:pointer;font-family:inherit}
.bt-changes:hover{border-color:var(--bt-accent);background:var(--bt-hover)}
.bt-changes:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-changes-unavailable{cursor:default;opacity:.78}
.bt-changes-unavailable:hover{border-color:var(--bt-line-2);background:var(--bt-card)}
.bt-changes-status{font-size:11px;line-height:15px;color:var(--bt-ink-3)}
.bt-changes-head{display:flex;align-items:center;gap:6px;min-width:0}
.bt-changes-ico{display:inline-flex;color:var(--bt-ink-2)}
.bt-changes-label{font-weight:540;white-space:nowrap}
.bt-changes-add{color:var(--bt-green);font-variant-numeric:tabular-nums}
.bt-changes-del{color:var(--bt-danger);font-variant-numeric:tabular-nums}
.bt-changes-files{display:flex;flex-wrap:wrap;gap:0 10px;min-width:0;color:var(--bt-ink-2)}
.bt-changes-file{font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}
.bt-changes-more{font-family:inherit}
[data-bt-layout=flat] .bt-changes{margin-left:0}
@media (max-width:640px){.bt-changes{margin-left:0}}
`
