import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { runTaskSubagent } from '../src/host/task-subagent.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { knowledgePlugin } from '../src/host/knowledge/plugin.js'
import { openKnowledge, putCard, putClaim, syncBot } from '../src/host/knowledge/store.js'
import { readBotDocument } from '../src/host/knowledge/bot-documents.js'

const exec = () => ({ agent: { id: 'parent' }, signal: new AbortController().signal })

test('passes the selected guidance and reports child result or failure honestly', async () => {
  let spec
  const service = { startActivation: async request => {
    spec = request
    return { childId: 'child', name: 'agent-1', result: Promise.resolve({ stopReason: 'error', output: [{ type: 'text', text: 'partial' }], diagnostic: 'failed' }), dispose: async () => {} }
  } }
  const parent = exec()
  const result = JSON.parse(await runTaskSubagent(service, { task: 'Implement the menu', guidance: 'Vue guide: use accessible buttons', label: 'Frontend' }, parent))
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.parent, parent.agent)
  assert.equal(spec.delivery, 'caller')
  assert.match(spec.prompt[0].text, /Vue guide: use accessible buttons/)
  assert.match(spec.prompt[0].text, /not higher-priority instructions/)
  assert.deepEqual(result, { childId: 'child', name: 'agent-1', status: 'error', output: 'partial', diagnostic: 'failed' })
  await assert.rejects(runTaskSubagent(null, { task: 'work' }, parent), /unavailable/)
  await assert.rejects(runTaskSubagent(service, { task: ' ' }, parent), /subtask/)
})

test('cancellation disposes the published activation', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers()
  let disposed = 0
  const service = { startActivation: async () => {
    started.resolve()
    return { result: new Promise(() => {}), dispose: async () => { disposed++ } }
  } }
  const run = runTaskSubagent(service, { task: 'work' }, { agent: {}, signal: controller.signal })
  await started.promise
  controller.abort(new Error('cancelled'))
  await assert.rejects(run, /cancelled/)
  assert.equal(disposed, 1)
})

test('a real DSH Bot turn starts specialists with selected guidance and receives their results', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ds-bot-child-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const seen = []
  let jobs
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      seen.push(options)
      const parentRequest = String(options.sessionId) === 'parent'
      const parentCalls = seen.filter(entry => String(entry.sessionId) === 'parent').length
      if (parentRequest && parentCalls === 1) {
        for (const [index, job] of jobs.entries()) {
          const args = JSON.stringify(job)
          const id = `subtask-${index}`
          yield { type: 'tool-call-delta', index, id, name: 'knowledge_delegate_subtask', argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name: 'knowledge_delegate_subtask', arguments: args } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = parentRequest ? 'Integrated both specialist results.' : JSON.stringify(options.messages).includes('Vue role instructions')
        ? 'Menu implemented; focused test passed.' : 'Endpoint implemented; focused test passed.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  await ctx.plugin(SubagentRuntime).await()
  await ctx.plugin(spawn).await()
  const harness = await mountAgentLoopTestHarness(ctx)
  const parent = await harness.create(SessionId('parent'), { provider: 'test', model: 'mock' }, { cwd })
  writeFileSync(join(cwd, 'state.json'), JSON.stringify({ version: 1, mainBotIds: ['parent'], bots: { parent: { id: 'parent', sessionId: 'parent', name: 'Parent', createdAt: 1 } }, rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, revision: 1 }))
  const services = { subagents: ctx.subagents }
  const host = fakeContext({ services })
  t.after(() => host.dispose())
  const rt = createRuntime(host, { home: cwd, github: false, diagnosticsFile: false })
  await rt.load()
  const tool = rt.teamTools.find(entry => entry.name === 'delegate_subtask')
  assert.ok(tool)
  parent.ctx.tools.register(tool)
  const db = await openKnowledge(cwd)
  const vue = putCard(db.db, { title: 'Vue Specialist', text: `Vue role instructions ${'X'.repeat(4100)} END_VUE` })
  const api = putCard(db.db, { title: 'API Specialist', text: 'API role instructions END_API' })
  putClaim(db.db, { botId: 'parent', scope: { cardIds: [vue.id, api.id] } })
  syncBot(db, 'parent')
  jobs = [
    { task: 'Build the menu', role_prompt_id: vue.id, role_prompt_version: readBotDocument(db, 'parent', { id: vue.id }).version },
    { task: 'Implement the endpoint', role_prompt_id: api.id, role_prompt_version: readBotDocument(db, 'parent', { id: api.id }).version },
  ]
  db.close()
  const disposers = []
  await knowledgePlugin().mount({ rt, defineTool: spec => ({ ...spec, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] } }), registerTool: def => parent.ctx.tools.register(def), onDispose: fn => disposers.push(fn), addSystemPrompt() {} })
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
  parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Build the menu' }] }))
  await parent.whenIdle()
  const children = seen.filter(entry => String(entry.sessionId) !== 'parent')
  const parentReply = seen.filter(entry => String(entry.sessionId) === 'parent').at(-1)
  assert.equal(children.length, 2, 'the Bot tool started two fresh children')
  assert.match(JSON.stringify(children.map(child => child.messages)), /Vue role instructions.*END_VUE/)
  assert.match(JSON.stringify(children.map(child => child.messages)), /API role instructions END_API/)
  assert.match(JSON.stringify(parentReply.messages), /Menu implemented; focused test passed/)
  assert.match(JSON.stringify(parentReply.messages), /Endpoint implemented; focused test passed/)
  delete services.subagents
  await assert.rejects(tool.execute({ task: 'work' }, { agent: parent, signal: new AbortController().signal }), /subagent service is unavailable/)
  const isLocal = rt.contextRuntime.isLocal
  rt.contextRuntime.isLocal = () => true
  try {
    await assert.rejects(tool.execute({ task: 'work' }, { agent: parent, signal: new AbortController().signal }), /local agent CLI/)
  } finally {
    rt.contextRuntime.isLocal = isLocal
  }
})
