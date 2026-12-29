import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { addKnowledgeEntry, registerKnowledge } from '../src/host/knowledge/register.js'

const CLI = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))
const fragment = '- insert:\n    - id: ds-bot-knowledge\n      name: ds-bot/knowledge-plugin\n'
function fixture(t, profile = 'web') {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-register-'))
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  t.after(() => rmSync(home, { force: true, recursive: true }))
  return { home, dir, file: join(dir, 'cordis.patch.yml') }
}

test('adds one entry to a normal patch without changing existing content', t => {
  const { home, file, dir } = fixture(t)
  const original = '# Keep my options\n- id: bot\n  name: ds-bot\n  config:\n    codeMode:\n      enabled: false\n'
  writeFileSync(file, original, { mode: 0o600 })
  const result = registerKnowledge({ home, profile: 'web' })
  assert.equal(result.changed, true)
  assert.equal(readFileSync(file, 'utf8'), original + fragment)
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  assert.equal(registerKnowledge({ home, profile: 'web' }).changed, false)
  assert.equal(readFileSync(file, 'utf8'), original + fragment)
  assert.deepEqual(readdirSync(dir), ['cordis.patch.yml'])
})

test('handles DSH empty-list template, comments, CRLF and missing patch', t => {
  const { home, file } = fixture(t)
  writeFileSync(file, '# Existing comment\r\n[]\r\n')
  registerKnowledge({ home, profile: 'web' })
  assert.equal(readFileSync(file, 'utf8'), '# Existing comment\r\n' + fragment.replaceAll('\n', '\r\n'))
  rmSync(file)
  assert.equal(registerKnowledge({ home, profile: 'web' }).changed, true)
  assert.equal(readFileSync(file, 'utf8'), fragment)
})

test('recognizes existing registrations and reports a disabled entry without overriding it', () => {
  const original = '- insert:\n    - id: my-knowledge\n      name: ds-bot/knowledge-plugin\n- id: my-knowledge\n  disabled: true\n'
  assert.deepEqual(addKnowledgeEntry(original), { changed: false, disabled: true, text: original })
})

test('fails closed on invalid YAML, conflicting ids, unsupported tags and complex flow lists', () => {
  for (const source of ['- insert: [', '- insert:\n    - id: ds-bot-knowledge\n      name: other\n', '- id: bot\n  config: !unknown value\n', '[{id: bot, name: ds-bot}]\n', 'some: mapping\n']) {
    assert.throws(() => addKnowledgeEntry(source))
  }
})

test('refuses an active lock, a symlink, nonexistent profile and unsafe profile name', t => {
  const { home, file } = fixture(t)
  writeFileSync(file, '[]\n')
  mkdirSync(join(home, 'bot'))
  writeFileSync(join(home, 'bot', 'state.lock'), '{}')
  assert.throws(() => registerKnowledge({ home, profile: 'web' }), /lock exists/)
  assert.equal(readFileSync(file, 'utf8'), '[]\n')
  rmSync(join(home, 'bot', 'state.lock'))
  assert.throws(() => registerKnowledge({ home, profile: '../web' }), /valid profile/)
  assert.throws(() => registerKnowledge({ home, profile: 'other' }), /does not exist/)
  const target = join(home, 'original')
  writeFileSync(target, '[]\n')
  rmSync(file)
  try { symlinkSync(target, file) } catch (error) { if (error.code === 'EPERM') return; throw error }
  assert.throws(() => registerKnowledge({ home, profile: 'web' }), /regular file/)
  assert.equal(readFileSync(target, 'utf8'), '[]\n')
})

test('CLI uses the selected home and profile, is idempotent, and does not download a model', t => {
  const { home, file } = fixture(t, 'desktop')
  writeFileSync(file, '# preserved\n[]\n')
  const run = () => spawnSync(process.execPath, [CLI, 'knowledge', 'register', '--profile', 'desktop', '--home', home], { encoding: 'utf8' })
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /Knowledge registered/)
  const second = run()
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /already registered/)
  assert.equal(readFileSync(file, 'utf8'), '# preserved\n' + fragment)
  assert.equal(existsSync(join(home, 'knowledge')), false)
})

test('CLI selects the configured DSH or desktop application data folder', t => {
  const web = fixture(t, 'web')
  const desktop = fixture(t, 'ds-bot')
  writeFileSync(web.file, '[]\n')
  writeFileSync(desktop.file, '[]\n')
  const env = { ...process.env, DSH_HOME: web.home, DS_BOT_HOME: desktop.home }
  const run = profile => spawnSync(process.execPath, [CLI, 'knowledge', 'register', '--profile', profile], { env, encoding: 'utf8' })
  const first = run('web')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(readFileSync(web.file, 'utf8'), fragment)
  assert.equal(readFileSync(desktop.file, 'utf8'), '[]\n')
  const second = run('ds-bot')
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readFileSync(desktop.file, 'utf8'), fragment)
})

test('the generated patch composes with the DSH bundle and retains bot settings', async () => {
  const { composeEntries } = await import('@deepseek-ai/dsh-app-boot')
  const { parse } = await import('yaml')
  const original = '- id: bot\n  config:\n    codeMode:\n      enabled: false\n'
  const patch = parse(addKnowledgeEntry(original).text)
  const result = composeEntries([[{ insert: [{ id: 'bot', name: 'ds-bot' }] }], patch])
  assert.deepEqual(result.find(row => row.id === 'bot').config, { codeMode: { enabled: false } })
  assert.equal(result.filter(row => row.name === 'ds-bot/knowledge-plugin').length, 1)
})
