import { createElement as h, useCallback, useEffect, useState } from 'react'
import { isMainOf } from './sources.js'
import { CheckIcon, ChevronRightIcon, PencilIcon, PlusIcon } from './icons.js'
import { AdminStar, BotAvatar, BotMark, RoomAvatar } from './mark.js'
import { AvatarEditor, Card, Row, InlineText, SwitchRow } from './bot-settings.js'
import { Segmented, useLinger } from './motion.js'
import { WorkingFolders } from './folder-menu.js'
import { PermissionPicker } from './permission-picker.js'
import { ChatBackgroundSection } from './appearance-page.js'
import { hostText, t } from './i18n.js'
import { ApprovalSettings } from './approval-settings.js'
import { groupBy } from './list-groups.js'

export const ROOM_MODES = [
  ['admin', 'Admin leads', 'The admin answers plain messages.'],
  ['everyone', 'Everyone', 'Every member answers in turn, admin first.'],
]

// Without an admin the host answers as everyone, whatever the stored mode says.
export const shownMode = (room, roster) => (roster.byId[room.admin] ? room.mode : 'everyone')

const matchesBot = (bot, query) => `${bot.name ?? ''} ${bot.role ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
const memberSearch = (value, onChange) => h('div', { className: 'bt-set-row bt-gs-search' }, h('input', { type: 'search', className: 'bt-input', value, placeholder: t('Search'), 'aria-label': `${t('Search')} · ${t('Members')}`, onChange: e => onChange(e.target.value) }))

function copyNameFor(room, rooms) {
  const base = room.name || 'Group'
  const names = new Set((rooms ?? []).map(entry => entry.name?.toLocaleLowerCase()))
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? ' copy' : ` copy ${index}`
    const name = `${base.slice(0, Math.max(0, 60 - suffix.length)).trimEnd()}${suffix}`
    if (!names.has(name.toLocaleLowerCase())) return name
  }
  return `${base.slice(0, 49).trimEnd()} copy`
}

export function roomSubtitle(room, roster) {
  const admin = roster.byId[room.admin]
  return [t('{count} members', { count: room.members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')
}

// One preset for every member in the group, or each member's own. Turning it on starts
// from DSH's default preset.
function GroupPermission({ room, catalog, update, disabled = false }) {
  if (!catalog?.options?.length) {
    return h(Card, { title: t('Permissions') },
      h('div', { className: 'bt-set-row bt-bs-row', role: 'note' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, t('Permissions are not available in this DeepSeek Harness')))))
  }
  const shared = room.permission !== undefined
  return h(Card, { title: t('Permissions') },
    h(SwitchRow, {
      label: t('Same for every member'), hint: t("Replaces each member's own permissions in this group."), on: shared, disabled,
      onChange: on => update({ permission: on ? catalog.defaultPreset ?? catalog.options[0].value : null }),
    }),
    shared ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-gs-perm bt-veil' },
      h(PermissionPicker, { catalog, saved: room.permission, wide: true, disabled, onPick: permission => update({ permission }) })) : null)
}

// A group's shared to-do list, shown in its details: every member sees the same items,
// open ones first. The user ticks, deletes, or clears the completed ones here. Adding
// is a Bot tool (`group_todo`), so this panel keeps no input of its own.
export function GroupTodos({ room, actions }) {
  const todos = [...(room.todos ?? [])].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const open = todos.filter(item => item.done !== true).length
  const done = todos.length - open
  return h('div', { className: 'bt-gt' },
    h('div', { className: 'bt-gt-head' },
      h('div', { className: 'bt-section-title' }, t('Shared to-do'), open > 0 ? h('span', { className: 'bt-note' }, ` ${t('{count} open', { count: open })}`) : null),
      done > 0 ? h('button', { type: 'button', className: 'bt-mini', onClick: () => { void actions.roomTodoClear?.(room.id).catch(() => {}) } }, t('Clear completed')) : null),
    todos.length === 0
      ? h('div', { className: 'bt-gt-empty' }, t('No shared to-dos yet. Ask a Bot in this group to add one.'))
      : todos.map(item => h('div', { key: item.id, className: `bt-gt-row${item.done === true ? ' is-done' : ''}` },
        h('label', { className: 'bt-gt-main' },
          h('input', {
            type: 'checkbox',
            checked: item.done === true,
            onChange: () => { void actions.roomTodoCheck?.(room.id, item.id, item.done !== true).catch(() => {}) },
          }),
          h('span', { className: 'bt-gt-text' }, item.text)),
        h('button', {
          type: 'button', className: 'bt-x', 'aria-label': t('Delete'), title: t('Delete'),
          onClick: () => { void actions.roomTodoRemove?.(room.id, item.id).catch(() => {}) },
        }, '×'))))
}

// A group chat's settings as grouped cards: its name and notice, who answers, its
// members and admin, its permissions, its sidebar place, and deleting it. The user may
// change all of it; the host enforces what Bots may change.
export function GroupSettingsForm({ room, roster, actions, run, onDeleted }) {
  const readOnly = Boolean(roster?.readOnly)
  const [editing, setEditing] = useState(false)
  const [editorShown, editorLeaving] = useLinger(editing && !readOnly, 120)
  const closeEditor = useCallback(() => setEditing(false), [])
  const [adding, setAdding] = useState(false)
  const [memberQuery, setMemberQuery] = useState('')
  const [addQuery, setAddQuery] = useState('')
  const [addSelection, setAddSelection] = useState(() => new Set())
  const [addingBusy, setAddingBusy] = useState(false)
  const [addError, setAddError] = useState('')
  const [copying, setCopying] = useState(false)
  const [copyName, setCopyName] = useState('')
  const [copyBusy, setCopyBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const matchingMembers = members.filter(member => matchesBot(member, memberQuery))
  const outside = roster.bots.filter(bot => !room.members.includes(bot.id))
  const selectedAdds = outside.filter(bot => addSelection.has(bot.id)).map(bot => bot.id)
  const admin = roster.byId[room.admin]
  const mode = shownMode(room, roster)
  const modeHint = ROOM_MODES.find(([id]) => id === mode)?.[2] ?? ''
  const update = patch => (readOnly ? undefined : run(actions.updateRoom(room.id, patch)))
  const openBot = (id) => { actions.closeSettings(); actions.openSession(id) }
  const toggleAdd = id => setAddSelection(current => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const startAdding = () => {
    if (readOnly || addingBusy) return
    setAddSelection(new Set())
    setAddQuery('')
    setAddError('')
    setAdding(true)
  }
  const cancelAdding = () => {
    if (addingBusy) return
    setAddSelection(new Set())
    setAddError('')
    setAdding(false)
  }
  const addSelected = async () => {
    if (readOnly || addingBusy || selectedAdds.length === 0) return
    setAddingBusy(true)
    setAddError('')
    try {
      let failure
      const request = Promise.resolve().then(() => actions.updateRoom(room.id, { add: selectedAdds })).catch(error => { failure = error; throw error })
      const done = await run(request)
      if (done === false) setAddError(hostText(failure?.message ?? t('Could not save. Try again.')))
      else {
        setAddSelection(new Set())
        setAdding(false)
      }
    } catch (error) {
      setAddError(hostText(error?.message ?? t('Could not save. Try again.')))
    } finally {
      setAddingBusy(false)
    }
  }
  const remove = () => {
    if (readOnly) return
    if (!confirming) { setConfirming(true); return }
    void Promise.resolve(run(actions.deleteRoom(room.id))).then((done) => { if (done) onDeleted?.() })
  }
  const startCopy = () => {
    if (readOnly || copyBusy || typeof actions.copyRoom !== 'function') return
    setCopyName(copyNameFor(room, roster.rooms))
    setCopying(true)
  }
  const createCopy = async () => {
    const name = copyName.trim()
    if (readOnly || copyBusy || typeof actions.copyRoom !== 'function' || name === '') return
    setCopyBusy(true)
    let copied
    let success = false
    try {
      const done = await run(actions.copyRoom(room.id, name).then(value => { copied = value }))
      success = done !== false && Boolean(copied?.id)
    } finally {
      setCopyBusy(false)
    }
    if (!success) return
    setCopying(false)
    actions.openSettings?.('groups', copied.id)
  }
  const memberRow = (member) => {
    const leads = room.admin === member.id
    return h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
      h('button', { type: 'button', className: 'bt-gs-who', title: t("Open {name}'s chat", { name: member.name }), onClick: () => openBot(member.id) },
        h(BotAvatar, { bot: member, size: 26, main: isMainOf(roster, member.id), admin: leads, live: false }),
        h('span', { className: 'bt-row-title' }, member.name),
        leads ? h('span', { className: 'bt-tag' }, t('Admin')) : null),
      leads
        ? h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, title: t('Leave the group without an admin'), onClick: () => update({ admin: null }) }, t('Unset'))
        : h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, onClick: () => update({ admin: member.id }) }, t('Make admin')),
      members.length > 2 ? h('button', { type: 'button', className: 'bt-x', disabled: readOnly, 'aria-label': t('Remove {name} from the group', { name: member.name }), title: t('Remove from group'), onClick: () => update({ remove: [member.id] }) }, '×') : null)
  }
  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h('div', { className: 'bt-avatar-anchor' },
        h('button', { type: 'button', className: 'bt-avatar-trigger', disabled: readOnly, 'aria-label': t('Edit group avatar'), 'aria-expanded': editing && !readOnly, onClick: () => { if (!readOnly) setEditing(value => !value) } },
          h(RoomAvatar, { room, roster, size: 64 }),
          h('span', { className: 'bt-avatar-pencil', 'aria-hidden': true }, h(PencilIcon))),
        editorShown ? h(AvatarEditor, { room, actions, run, onClose: closeEditor, leaving: editorLeaving }) : null),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-bs-name' }, room.name),
        h('span', { className: 'bt-bs-sub' }, roomSubtitle(room, roster)))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name'), hint: t('Leave it empty to name the group after its members.') },
        h(InlineText, { label: t('Group name'), value: room.named ? room.name : '', placeholder: t('Name after members'), maxLength: 60, disabled: readOnly, onSave: name => update({ name }) })),
      h(Row, { label: t('Notice'), hint: t('Every member reads it before speaking in this group.'), stack: true },
        h(InlineText, { label: t('Group notice'), value: room.notice, multiline: true, maxLength: 2000, disabled: readOnly, placeholder: t('Shared instructions every member reads before speaking…'), onSave: notice => update({ notice }) }))),
    h(Card, { title: t('Who answers') },
      h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h(Segmented, { label: t('Who answers'), value: mode }, ROOM_MODES.map(([id, label]) => h('button', {
          key: id, type: 'button', 'aria-pressed': mode === id, disabled: readOnly || (id === 'admin' && !admin),
          title: id === 'admin' && !admin ? t('Choose an admin first') : undefined,
          onClick: () => { if (!readOnly && mode !== id) void update({ mode: id }) },
        }, t(label)))),
        h('span', { key: mode, className: 'bt-set-hint bt-veil' }, `${t(modeHint)} ${t('Use @Name in your message to choose who answers.')}`))),
    h(GroupPermission, { room, catalog: roster.permissions, update, disabled: readOnly }),
    h(Card, { title: t('Working folder') },
      h(WorkingFolders, {
        workDir: room.workDir,
        extraDirs: room.extraDirs,
        group: true,
        multiple: true,
        actions,
        run,
        disabled: readOnly,
        onChange: patch => update(patch),
      })),
    h(ApprovalSettings, { target: room, group: true, roster, Card }),
    h(Card, { title: t('Members · {count}', { count: members.length }) },
      members.length > 12 ? memberSearch(memberQuery, setMemberQuery) : null,
      members.length > 12 ? groupBy(matchingMembers, member => typeof member.role === 'string' ? member.role.trim() : '').map(([role, group]) =>
        h('section', { key: role, className: 'bt-gs-member-group', 'aria-label': role || t('Other') },
          h('div', { className: 'bt-gs-group-title' }, role || t('Other')),
          group.map(memberRow))) : matchingMembers.map(memberRow),
      members.length > 12 && matchingMembers.length === 0 ? h('div', { className: 'bt-set-row bt-set-hint' }, t('No results')) : null,
      adding && !readOnly
        ? [
          outside.length > 12 ? h('div', { key: 'search' }, memberSearch(addQuery, setAddQuery)) : null,
          h('div', { key: 'picks', className: 'bt-gs-add-picks', role: 'group', 'aria-label': t('Select Bots') },
            outside.filter(bot => matchesBot(bot, addQuery)).map(bot => {
              const selected = addSelection.has(bot.id)
              return h('button', {
                key: bot.id, type: 'button', role: 'checkbox', className: 'bt-set-row bt-bs-row bt-gs-pick',
                'aria-checked': selected, disabled: addingBusy, onClick: () => toggleAdd(bot.id),
              },
              h(BotMark, { bot, size: 22 }),
              h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, bot.name)),
              h('span', { className: 'bt-gs-pick-mark', 'aria-hidden': true }, selected ? h(CheckIcon) : h(PlusIcon)))
            })),
          addError ? h('div', { key: 'error', className: 'bt-set-row bt-error', role: 'alert' }, addError) : null,
          h('div', { key: 'actions', className: 'bt-set-row bt-bs-row bt-gs-add-actions' },
            h('span', { className: 'bt-set-hint', 'aria-live': 'polite' }, t('{count} selected', { count: selectedAdds.length })),
            h('div', { className: 'bt-gs-add-buttons' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: addingBusy, onClick: cancelAdding }, t('Cancel')),
              h('button', { type: 'button', className: 'bt-send bt-soft-sm bt-gs-add-submit', disabled: addingBusy || selectedAdds.length === 0, onClick: addSelected }, t(addingBusy ? 'Saving…' : 'Add'))))]
        : outside.length > 0
          ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: startAdding }, h(PlusIcon), t('Add member'))
          : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' },
        // The host checks for two members on every change, even a rename.
        members.length < 2 ? t('Add a Bot first: a group chat needs at least two.')
          : admin ? t('As admin, {name} can assign work to members, change group settings, and post here.', { name: admin.name })
            : t('No admin yet. An admin can assign work to members, change group settings, and post here.')))),
    h(ChatBackgroundSection, { owner: room, ownerKind: 'room', actions, run, Section: Card, disabled: readOnly }),
    h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), hint: t('Kept above the other chats.'), on: room.pinned === true, disabled: readOnly, onChange: pinned => run(actions.setFlags(room.id, { pinned })) }),
      h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: room.hidden === true, disabled: readOnly, onChange: hidden => run(actions.setFlags(room.id, { hidden })) })),
    h(Card, { title: t('Manage') },
      copying
        ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
          h('label', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, t('New group name')),
            h('input', { className: 'bt-bs-input', 'aria-label': t('New group name'), value: copyName, maxLength: 60, disabled: copyBusy, onChange: event => setCopyName(event.target.value) })),
          h('span', { className: 'bt-set-hint' }, t('Members and group settings are copied, but not chat history or workspace folders. Choose the new workspace in the copied group settings.')),
          h('div', { className: 'bt-set-row bt-bs-row bt-gs-add-actions' },
            h('span', { className: 'bt-set-hint', 'aria-live': 'polite' }, copyBusy ? t('Copying…') : ''),
            h('div', { className: 'bt-gs-add-buttons' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: copyBusy, onClick: () => setCopying(false) }, t('Cancel')),
              h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: copyBusy || copyName.trim() === '' || typeof actions.copyRoom !== 'function', onClick: createCopy }, t('Create copy')))))
        : h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly || typeof actions.copyRoom !== 'function', onClick: startCopy },
          h('span', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, t('Copy group')),
            h('span', { className: 'bt-set-hint' }, t('Create a fresh group chat with the same Bot team.')))),
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', disabled: readOnly, 'data-confirm': confirming || undefined, onClick: remove },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, confirming ? t('Delete {name}?', { name: room.name }) : t('Delete group')),
          h('span', { className: 'bt-set-hint' }, confirming ? t('Click again to delete. Its history is archived.') : t('Removes the group chat. Its members stay on the team.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))))
}

// A new group chat from Settings: its admin first, then the other members, then a name
// if the member names will not do.
export function NewGroupForm({ roster, actions, run, onCreated, onCancel }) {
  const [admin, setAdmin] = useState(null)
  const [members, setMembers] = useState([])
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const toggle = id => setMembers(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id]))
  const pickAdmin = (id) => { setAdmin(id); setMembers(list => list.filter(item => item !== id)) }
  const create = async () => {
    if (busy || admin === null || members.length === 0) return
    setBusy(true)
    let room
    const done = await run(actions.createRoom([admin, ...members], { admin, greet: true, ...(name.trim() ? { name: name.trim() } : {}) }).then((value) => { room = value }))
    if (done && room) onCreated(room)
    else setBusy(false)
  }
  const chip = (bot, on, onClick, role) => h('button', {
    key: bot.id, type: 'button', role, className: 'bt-ng-chip', 'aria-checked': on, onClick,
  }, h(BotAvatar, { bot, size: 22, badge: false, live: false }), h('span', { className: 'bt-ng-name' }, bot.name), on && role === 'radio' ? h(AdminStar) : null)
  return h('div', { className: 'bt-set-card bt-ng' },
    roster.bots.length > 12 ? memberSearch(query, setQuery) : null,
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label bt-ng-label' }, h(AdminStar), t('Choose the group admin'))),
      h('div', { className: 'bt-ng-picks', role: 'radiogroup', 'aria-label': t('Group admin') },
        roster.bots.filter(bot => matchesBot(bot, query)).map(bot => chip(bot, admin === bot.id, () => pickAdmin(bot.id), 'radio')))),
    admin === null ? null : h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Who to chat with…'))),
      h('div', { className: 'bt-ng-picks', role: 'group', 'aria-label': t('Members') },
        roster.bots.filter(bot => bot.id !== admin && matchesBot(bot, query)).map(bot => chip(bot, members.includes(bot.id), () => toggle(bot.id), 'checkbox')))),
    admin === null || members.length === 0 ? null : h('label', { className: 'bt-set-row bt-bs-row bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Name'))),
      h('input', { className: 'bt-bs-input', value: name, maxLength: 60, placeholder: t('Name after members'), onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || admin === null || members.length === 0, onClick: () => void create() }, t('Create group chat'))))
}

export const GROUP_SETTINGS_CSS = `
.bt-ng{animation:bt-q-in .4s cubic-bezier(.22,1,.36,1),bt-veil-in .2s ease-out}
.bt-ng-step{animation:bt-veil-in .22s ease-out}
.bt-ng-label{display:inline-flex;align-items:center;gap:6px}
.bt-ng-picks{display:flex;flex-wrap:wrap;gap:6px;max-height:240px;overflow-y:auto}
.bt-gs-search input{width:100%;min-width:0}
.bt-ng-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,scale .3s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-chip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ng-chip:active{scale:.96}
.bt-ng-chip[aria-checked=true]{background:var(--bt-active);border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-ng-chip .bt-admin-star{animation:bt-check-pop .4s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-name{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.bt-ng,.bt-ng-step,.bt-ng-chip .bt-admin-star{animation:none}}
.bt-gs-group-title{padding:8px 12px 3px;font-size:12px;font-weight:600;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-gs-member{gap:8px}
.bt-gs-who{flex:1;display:flex;align-items:center;gap:8px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-gs-who .bt-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-gs-who:hover .bt-row-title{text-decoration:underline;text-underline-offset:2px}
.bt-gs-add{gap:8px;color:var(--bt-ink-2)}
.bt-gs-add-picks{display:flex;flex-direction:column;gap:2px;max-height:280px;overflow-y:auto}
.bt-gs-pick{gap:10px;width:100%;text-align:left;cursor:pointer;animation:bt-rise .16s ease-out}
.bt-gs-pick[aria-checked=true]{background:var(--bt-active);border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-gs-pick:disabled{cursor:default;opacity:.7}
.bt-gs-pick-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;margin-left:auto;color:var(--bt-ink-3)}
.bt-gs-pick[aria-checked=true] .bt-gs-pick-mark{color:var(--bt-accent)}
.bt-gs-pick-mark svg{width:14px;height:14px}
.bt-gs-add-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.bt-gs-add-actions>.bt-set-hint{flex:1;min-width:110px}
.bt-gs-add-buttons{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.bt-bs-stack .bt-seg{align-self:stretch}
.bt-gt{display:flex;flex-direction:column;gap:4px}
.bt-gt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-gt-head>.bt-section-title{margin:0}
.bt-gt-head>.bt-mini{flex:none}
.bt-gt-row{display:flex;align-items:flex-start;gap:4px;padding:3px 0;font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-gt-main{flex:1;display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer}
.bt-gt-row input{margin:2px 0 0;flex:none;accent-color:var(--bt-accent);cursor:pointer}
.bt-gt-text{min-width:0;overflow-wrap:anywhere}
.bt-gt-row.is-done .bt-gt-text{color:var(--bt-ink-3);text-decoration:line-through}
.bt-gt-row .bt-x{flex:none;margin-top:-3px}
.bt-gt-empty{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-gs-pick{animation:none}}
`
