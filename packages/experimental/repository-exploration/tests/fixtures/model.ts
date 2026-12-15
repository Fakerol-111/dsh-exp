/** External model substitute recording the first request admitted by the production CLI. */

import { appendFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'

class RecordingAdapter extends LlmAdapter {
  #calls = 0
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 128000 }, defaultMaxTokens: 1024 }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.#calls++
    const path = process.env['REPOSITORY_EXPLORATION_MODEL_LOG']
    if (!path) throw new Error('Missing fixture model log')
    appendFileSync(path, JSON.stringify({ provider: options.provider, model: options.model,
      messages: options.messages, tools: options.tools, purpose: options.purpose ?? null }) + '\n')
    if (process.env['REPOSITORY_EXPLORATION_TOOL_SMOKE'] === '1' && this.#calls === 1) {
      const id = brandString<ToolCallId>('container-preflight-bash')
      const argumentsText = JSON.stringify({ command: 'python -c "import pytest; print(\'container-tools-ready\')"', description: 'Check container Python test dependencies' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: argumentsText }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: argumentsText } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: 'Source context received.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'repository-exploration-model-fixture'
export const inject = ['llm', 'sessions']

/**
 * Record the main model and durable session output.
 * @param ctx - fixture composition context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.llm.registerAdapter(['repository-exploration-test'], new RecordingAdapter()))
  const path = process.env['REPOSITORY_EXPLORATION_SESSION_LOG']
  if (!path) throw new Error('Missing fixture session log')
  ctx.on('session/event', (_session, event) => { appendFileSync(path, JSON.stringify(event) + '\n') })
}
