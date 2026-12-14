import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyTerm, termOf, termPattern } from '../src/client/team-term.js'
import { DEFAULT_TEAM_TERM, TEAM_TERM_IDS } from '../src/shared/team-term.js'
import { localeKey, loadAllLocales, registerLocalePack, setTeamTerm, t } from '../src/client/i18n.js'
import { DE } from '../src/client/locales/de.js'
import { ES } from '../src/client/locales/es.js'
import { FR } from '../src/client/locales/fr.js'
import { JA } from '../src/client/locales/ja.js'
import { KO } from '../src/client/locales/ko.js'
import { ZH } from '../src/client/locales/zh.js'

const employee = termOf('employee')

test('the shared list and the client list name every term the host accepts', () => {
  for (const id of TEAM_TERM_IDS) assert.equal(termOf(id).id, id)
  assert.equal(DEFAULT_TEAM_TERM, 'bot')
  assert.equal(termOf('not-a-term').id, 'bot', 'an unknown pref falls back to Bot')
})

test('the Bot term leaves the copy exactly as the locale wrote it', () => {
  assert.equal(applyTerm('Bots · 12', termOf('bot')), 'Bots · 12')
  assert.equal(applyTerm('Main Bot', termOf('bot')), 'Main Bot')
})

test('a chosen term keeps its form: plural, possessive and the Main role', () => {
  const cases = [
    ['Bots · 12', 'Employees · 12'],
    ['All Bots', 'All Employees'],
    ['A group chat needs at least two Bots', 'A group chat needs at least two Employees'],
    ["Click again to remove. Other Bots can then read its folder", 'Click again to remove. Other Employees can then read its folder'],
    ["Delete {name}? Bots lose it at once.", 'Delete {name}? Employees lose it at once.'],
    ['Main Bot', 'Main Employee'],
    ['Make Main Bot', 'Make Main Employee'],
    ['Main Bots', 'Main Employees'],
    ['Remove Main Bot role', 'Remove Main Employee role'],
    ['Bot mode', 'Employee mode'],
    ['a Bot', 'an Employee'],
    ['A Bot', 'An Employee'],
  ]
  for (const [text, expected] of cases) assert.equal(applyTerm(text, employee), expected)
})

test('a word inside a longer name is never rewritten', () => {
  const kept = [
    'DS Bot is open source',
    'Bottom',
    'Chatbot',
    'Botany',
    'Robotics',
    'DS Bot {version} is available',
    'Bots',
  ]
  assert.equal(applyTerm('DS Bot is open source', employee), 'DS Bot is open source')
  assert.equal(applyTerm('Bottom', employee), 'Bottom')
  assert.equal(applyTerm('Chatbot', employee), 'Chatbot')
  assert.equal(applyTerm('Botany', employee), 'Botany')
  assert.equal(applyTerm('Robotics', employee), 'Robotics')
  assert.equal(applyTerm('DS Bot {version} is available', employee), 'DS Bot {version} is available')
  assert.notEqual(applyTerm('Bots', employee), 'Bots')
  for (const text of kept.slice(0, 6)) assert.equal(applyTerm(text, employee), text)
})

test('copy that already uses another word is left alone', () => {
  assert.equal(applyTerm('Agents', termOf('agent')), 'Agents', 'a term never renames itself twice')
  assert.equal(applyTerm('Bots', termOf('agent')), 'Agents')
})

test('workflow copy keeps its wording and gets a term that reads', () => {
  assert.equal(applyTerm('delegate_work hands another Bot a task', employee), 'delegate_work hands another Employee a task')
  assert.equal(termPattern().test('Bots'), true)
  assert.equal(termPattern().test('DS Bot'), false)
  assert.equal(termPattern().test('Employees'), false, 'the pattern reads the copy, not the chosen word')
})

test('the pattern is global and stateless across strings', () => {
  const pattern = termPattern()
  const first = 'Bot and Bot'.replace(pattern, 'Employee')
  const second = 'Bot'.replace(pattern, 'Employee')
  assert.equal(first, 'Employee and Employee')
  assert.equal(second, 'Employee')
})

test('copy from every locale follows the chosen term', async () => {
  await loadAllLocales()
  const packs = { zh: ZH, ja: JA, ko: KO, es: ES, fr: FR, de: DE }
  try {
    setTeamTerm('employee')
    for (const [lang, dict] of Object.entries(packs)) {
      registerLocalePack(lang, { dict })
      const shown = applyTerm(dict.Bots ?? 'Bots', employee)
      assert.equal(shown.includes('Bot'), false, `${lang} still shows Bot in "${shown}"`)
    }
    // The locale packs render the word in their own copy, which the term then settles.
    assert.equal(applyTerm('主 Bot', employee), '主 Employee')
    assert.equal(applyTerm('메인 Bot', employee), '메인 Employee')
    assert.equal(applyTerm('Bot principal', employee), 'Employee principal')
  } finally {
    setTeamTerm('bot')
  }
})

test('changing the term moves localeKey so memoized copy redraws', async () => {
  await loadAllLocales()
  try {
    const before = localeKey()
    setTeamTerm('coworker')
    assert.notEqual(localeKey(), before)
    const settled = localeKey()
    setTeamTerm('coworker')
    assert.equal(localeKey(), settled, 'setting the same term is not a change')
    setTeamTerm('bot')
  } finally {
    setTeamTerm('bot')
  }
})

test('t() applies the term, and English needs no dictionary', () => {
  try {
    setTeamTerm('employee')
    assert.equal(t('Bots'), 'Employees')
    assert.equal(t('Message {name}', { name: 'Chief' }), 'Message Chief')
    assert.equal(t('DS Bot {version}', { version: '1.0' }), 'DS Bot 1.0')
  } finally {
    setTeamTerm('bot')
  }
  assert.equal(t('Bots'), 'Bots')
})
