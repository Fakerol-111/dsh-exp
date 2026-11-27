/**
 * Host checkpoint settlement through the real Agent Loop.
 *
 * These tests prove the wiring, not a model's success: a scripted model, a
 * real loop, and a real checkpoint command (a Node script that prints the host
 * check result line). What is asserted is that the gate runs at the step
 * boundary, that a passing checkpoint stops the executor without another
 * request, that a failing one returns the result inside the next step, that an
 * identical tree is never checked twice, and that an infrastructure failure is
 * never read as a code failure.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as plugin from '../src/index.ts'

/** The checkpoint command decides from the workspace, so the check is real I/O. */
const CHECK_SCRIPT = `import { existsSync, readFileSync } from 'node:fs'
const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
const target = read('sub.txt').includes('final')
const regression = !existsSync('break-regression')
const segments = [
	{ name: 'target', state: target ? 'passed' : 'failed', exit: target ? 0 : 1, seconds: 0.01,
		summary: target ? [] : ['target: sub.txt does not hold final'] },
	{ name: 'normal', state: 'passed', exit: 0, seconds: 0.01, summary: [] },
	{ name: 'regression', state: regression ? 'passed' : 'failed', exit: regression ? 0 : 1, seconds: 0.01,
		summary: regression ? [] : ['regression: a necessary public check failed'] }
]
const state = segments.every((segment) => segment.state === 'passed') ? 'passed' : 'failed'
console.log('HOST-CHECK-RESULT ' + JSON.stringify({
	state,
	treeDigest: process.env.DSH_SETTLEMENT_TREE_DIGEST ?? '',
	segments
}))
process.exit(state === 'passed' ? 0 : 1)
`

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: ScriptedAdapter
  readonly workspace: string
  readonly artifacts: string
}

let activeCtx: Context | undefined
let activeDir: string | undefined

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  if (activeDir !== undefined) rmSync(activeDir, { recursive: true, force: true })
  activeDir = undefined
})

/** Stream one text-only assistant message. */
function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Stream one tool call. */
function toolCallChunks(callId: string, name: string, args: Record<string, unknown>): StreamChunk[] {
  const id = brandString<ToolCallId>(callId)
  const json = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json.slice(0, 7) },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json.slice(7) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** Stream several tool calls in one assistant message. */
function toolCallsChunks(calls: readonly { callId: string; name: string; args: Record<string, unknown> }[]): StreamChunk[] {
  const chunks: StreamChunk[] = []
  calls.forEach((call, index) => {
    const id = brandString<ToolCallId>(call.callId)
    const json = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: json },
      { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: json } },
    )
  })
  chunks.push(
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  )
  return chunks
}

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ((options: GenerateOptions) => StreamChunk[])[]) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model, inputModalities: ['text'],
      context: { contextWindow: 8_000 }, toolUpdate: 'in-history',
    })
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'mock-model', name: 'Mock' }])
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('scripted adapter exhausted')
    for (const chunk of entry(options)) {
      if (options.signal?.aborted === true) throw new Error('aborted')
      yield chunk
    }
  }
}

interface SetupOptions {
  readonly script: ((options: GenerateOptions) => StreamChunk[])[]
  /** Settlement policy; absent mounts a plugin with no settlement at all. */
  readonly settlement?: Record<string, unknown> | false
  /** Checkpoint command override, for an infrastructure failure. */
  readonly command?: string
}

/** Boot the real Agent Loop with settlement mounted and no Decision client. */
async function setup(options: SetupOptions): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'decision-routing-settlement-'))
  activeDir = root
  const workspace = join(root, 'ws')
  const artifacts = join(root, 'artifacts')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(join(workspace, 'check.mjs'), CHECK_SCRIPT, 'utf8')

  const adapter = new ScriptedAdapter([...options.script])
  const ctx = new Context()
  activeCtx = ctx
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.tools.register(defineContentToolFixture({
    name: 'edit_note',
    description: 'Write the note file.',
    parameters: {
      path: { type: 'string', description: 'Relative path.' },
      content: { type: 'string', description: 'File content.' },
    },
    execute: async (args, exec) => {
      const cwd = exec.agent?.session.header.cwd ?? workspace
      writeFileSync(join(cwd, args.path), args.content)
      return [{ type: 'text', text: `wrote ${args.path}` }]
    },
  }))
  ctx.tools.register(defineContentToolFixture({
    name: 'read_note',
    description: 'Read the note file without changing it.',
    parameters: { path: { type: 'string', description: 'Relative path.' } },
    execute: async (args, exec) => {
      const cwd = exec.agent?.session.header.cwd ?? workspace
      return [{ type: 'text', text: existsSync(join(cwd, args.path)) ? readFileSync(join(cwd, args.path), 'utf8') : '' }]
    },
  }))
  await ctx.plugin(plugin, {
    enabled: false,
    stages: { taskStart: false, agentLoop: false },
    ...options.settlement === false ? {} : {
      settlement: {
        enabled: true,
        applyTo: 'all',
        checkpoint: {
          id: 'cp-test',
          command: options.command ?? 'node check.mjs',
          label: 'the note file must hold the final line',
        },
        maxRuns: 4,
        checkTimeoutMs: 20_000,
        artifactDir: artifacts,
        ...options.settlement ?? {},
      },
    },
  })
  const agent = await ctx.agentLoop.create(
    brandString<SessionId>('settlement-agent'),
    { provider: 'mock', model: 'mock-model' },
    { cwd: workspace },
  )
  return { ctx, agent, adapter, workspace, artifacts }
}

/** Send the first user turn. */
function send(agent: Agent): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'make sub.txt hold the final line' }],
    source: { kind: 'user' },
  }))
}

/** Wait until the agent is idle, then return its committed events. */
async function settle(agent: Agent): Promise<void> {
  send(agent)
  await agent.whenIdle()
}

/** Parsed ledger written by the host. */
function ledger(artifacts: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(artifacts, 'settlement-ledger.json'), 'utf8')) as Record<string, unknown>
}

/** Parsed audit lines written by the host. */
function audit(artifacts: string): readonly Record<string, unknown>[] {
  const path = join(artifacts, 'settlement.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

/** Files under one directory, recursively. */
function files(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll('\\', '/'))
}

describe('host checkpoint settlement in the Agent Loop', () => {
  it('verifies at the step boundary and stops the executor without another request', async () => {
    const harness = await setup({
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'final\n' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    // The gate ran inside step 2's pre-step: the model never sent a second request.
    expect(harness.adapter.requests).toHaveLength(1)
    const ended = harness.agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
    expect(ended.at(-1)?.data.reason).toEqual({ kind: 'blocked' })

    const record = ledger(harness.artifacts)
    expect(record['verified']).toBe(true)
    expect(record['hostStopReason']).toBe('checkpoint_verified')
    expect(record['verifiedAt']).toBe('runtime_boundary')
    expect(record['modelStopReason']).toBe('blocked')
    expect(record['runs']).toBe(1)
    expect(record['cacheHits']).toBe(0)
    expect(typeof record['patchSha256']).toBe('string')
    expect(files(harness.artifacts)).toContain('verified.patch')
    expect(readFileSync(join(harness.artifacts, 'verified.patch'), 'utf8')).toContain('+final')
    // One settlement, one delivery: the audit holds a single verified line.
    expect(audit(harness.artifacts).filter(line => line['kind'] === 'settlement/verified')).toHaveLength(1)
  })

  it('returns a failed checkpoint inside the next step and settles when it passes', async () => {
    const harness = await setup({
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'one\n' }),
        () => toolCallChunks('call-2', 'edit_note', { path: 'sub.txt', content: 'final\n' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    expect(harness.adapter.requests).toHaveLength(2)
    const second = harness.adapter.requests[1]
    const note = JSON.stringify(second?.messages ?? [])
    expect(note).toContain('did not pass')
    expect(note).toContain('target: failed')

    const record = ledger(harness.artifacts)
    expect(record['verified']).toBe(true)
    expect(record['runs']).toBe(2)
    const states = (record['checks'] as { state: string }[]).map(check => check.state)
    expect(states).toEqual(['failed', 'passed'])
  })

  it('never re-checks an identical tree', async () => {
    const harness = await setup({
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'one\n' }),
        () => toolCallChunks('call-2', 'read_note', { path: 'sub.txt' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    const record = ledger(harness.artifacts)
    expect(record['runs']).toBe(1)
    expect(record['cacheHits']).toBeGreaterThanOrEqual(1)
    expect(record['verified']).toBe(false)
    expect(record['hostStopReason']).toBe('executor_ended_unverified')
  })

  it('treats a check that cannot run as a host failure, not a code failure', async () => {
    const harness = await setup({
      command: 'node missing-check.mjs',
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'final\n' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    const record = ledger(harness.artifacts)
    expect(record['verified']).toBe(false)
    const checks = record['checks'] as { state: string }[]
    expect(checks[0]?.state).toBe('not_executed')
    // The model was told the check could not run and was not asked to fix code.
    const note = JSON.stringify(harness.adapter.requests[1]?.messages ?? [])
    expect(note).toContain('NOT checked')
    expect(note).toContain('host-side failure')
  })

  it('refuses the next request once the chain budget is spent', async () => {
    const harness = await setup({
      settlement: {
        budget: { totalTokens: 5, spentTokens: 0 },
      },
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'one\n' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    expect(harness.adapter.requests).toHaveLength(1)
    const record = ledger(harness.artifacts)
    expect(record['hostStopReason']).toBe('token_budget_exhausted')
    expect(record['verified']).toBe(false)
    const usage = record['usage'] as { spentTokens: number }
    expect(usage.spentTokens).toBeGreaterThan(5)
  })

  it('does not settle when a necessary regression fails', async () => {
    const harness = await setup({
      script: [
        // The target work and a broken public behavior land in the same batch:
        // the target passes, the regression fails, and the host must not settle.
        () => toolCallsChunks([
          { callId: 'call-1', name: 'edit_note', args: { path: 'sub.txt', content: 'final\n' } },
          { callId: 'call-2', name: 'edit_note', args: { path: 'break-regression', content: 'x' } },
        ]),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)

    const record = ledger(harness.artifacts)
    expect(record['verified']).toBe(false)
    expect(record['hostStopReason']).toBe('executor_ended_unverified')
    const checks = record['checks'] as { state: string; segments: { name: string; state: string }[] }[]
    expect(checks[0]?.state).toBe('failed')
    const regression = checks[0]?.segments.find(segment => segment.name === 'regression')
    expect(regression?.state).toBe('failed')
    // The executor was told, and kept working inside the budget.
    expect(harness.adapter.requests).toHaveLength(2)
    expect(JSON.stringify(harness.adapter.requests[1]?.messages ?? [])).toContain('regression: failed')
  })

  it('keeps the executor when settlement is not configured', async () => {
    const harness = await setup({
      settlement: false,
      script: [
        () => toolCallChunks('call-1', 'edit_note', { path: 'sub.txt', content: 'one\n' }),
        () => textChunks('done'),
      ],
    })
    await settle(harness.agent)
    expect(harness.adapter.requests).toHaveLength(2)
    const ended = harness.agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
    expect(ended.at(-1)?.data.reason).toEqual({ kind: 'completed' })
    expect(files(harness.artifacts)).not.toContain('settlement-ledger.json')
  })
})
