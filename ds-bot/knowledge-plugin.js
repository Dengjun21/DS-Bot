// Optional DSH entry point; register in the profile and enable in DS Bot Plugins.
import { knowledgePlugin } from './src/host/knowledge/plugin.js'

export const name = 'ds-bot-knowledge'
export const inject = ['dsBotPlugins']

export function apply(ctx, config = {}) {
  const unregister = ctx.dsBotPlugins.registerPlugin(knowledgePlugin({ embeddings: config.embeddings !== false }))
  ctx.effect(() => unregister, 'ds-bot: knowledge plugin registration')
}
