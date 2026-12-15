/** In-process lifecycle coverage complements the production Loader and recorded-session cases. */

import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import BashLocal from '@deepseek-ai/dsh-bash-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { afterEach, expect, it, vi } from 'vitest'
import * as explorer from '../src/index.ts'
import type { Question } from '../src/types.ts'

class MainModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 128000 }, defaultMaxTokens: 1024 }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'text-delta', index: 0, text: 'Source received.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

async function setup(options: {
  disabled?: boolean
  rejectAll?: boolean
  missingCredential?: boolean
  withoutGit?: boolean
  modified?: boolean
  shellMaxOutputBytes?: number
} = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-jev-plugin-'))
  const cwd = join(folder, 'repo')
  await mkdir(join(cwd, 'src'), { recursive: true })
  await writeFile(join(cwd, 'src/total.py'), 'def total(value):\n    return value\n')
  if (!options.withoutGit) {
    execFileSync('git', ['init', '-q'], { cwd })
    execFileSync('git', ['add', '.'], { cwd })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'base'], { cwd })
  }
  if (options.modified) await writeFile(join(cwd, 'src/total.py'), 'def total(value):\n    return value + 1\n')
  const ctx = new Context()
  const adapter = new MainModel()
  vi.stubEnv('JEV_PLUGIN_FIXTURE_KEY', options.missingCredential ? '' : 'private-fixture-key')
  const requests: { model: string; input: string; questions: Question[] }[] = []
  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== 'string') throw new Error('Fixture requires a JSON body')
    const body = JSON.parse(init.body) as typeof requests[number]
    requests.push(body)
    return new Response(JSON.stringify({ model: body.model, answers: body.questions.map(question => ({ type: 'choice', name: question.name,
      choice: options.rejectAll ? question.choices.at(-1)?.value : question.choices[0]?.value })), usage: { input_tokens: 17 } }))
  })
  const config: explorer.Config = { handoffMode: 'source', enabled: !options.disabled, endpoint: 'https://fixture.invalid/decisions', model: 'fixture-jev',
    apiKeyEnv: 'JEV_PLUGIN_FIXTURE_KEY', requestTimeoutMs: 1000, timeoutMs: 5000,
    promptsDirectory: fileURLToPath(new URL('../src/prompts/', import.meta.url)), auditDirectory: join(folder, 'audit'),
    concurrency: 2, batchObjects: 2, maxRequestBytes: 65536, maxFileBytes: 100000, maxSourceBytes: 1000000,
    maxChunkBytes: 12000, maxHandoffBytes: 8000, maxHandoffIndexBytes: 2000, maxInventoryEntries: 1000,
    previewLines: 40, treeDepth: 2, maxRounds: 4, excludedDirectoryNames: ['.git'], protectedFilePatterns: ['(^|/)\\.env($|\\.)'] }
  try {
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(SubprocessLocal)
    await ctx.plugin(BashLocal, options.shellMaxOutputBytes === undefined ? {} : { maxOutputBytes: options.shellMaxOutputBytes })
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: cwd })
    ctx.effect(() => ctx.llm.registerAdapter(['fixture'], adapter))
    const feature = ctx.plugin(explorer, config)
    await feature.await()
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('jev-plugin-fixture'), { provider: 'fixture', model: 'main' }, { cwd })
    return { ctx, adapter, requests, config, feature, agent, folder, cwd,
      async close() { await ctx.fiber.dispose(); await rm(folder, { recursive: true, force: true }) } }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}

it('records source facts and appends evidence only once across real turns', async () => {
  const fixture = await setup()
  try {
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate the implementation of total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.adapter.requests).toHaveLength(1)
    expect(fixture.requests).toHaveLength(3)
    const first = fixture.adapter.requests[0]
    expect(first?.messages.filter(message => message.source?.kind === 'repository-exploration')).toHaveLength(1)
    const runs = await readdir(fixture.config.auditDirectory)
    const audit = join(fixture.config.auditDirectory, runs[0] ?? '')
    expect(await readFile(join(audit, 'main-agent-context.md'), 'utf8')).toContain('1: def total(value):')
    expect(await readFile(join(audit, 'trajectory.jsonl'), 'utf8')).not.toContain('private-fixture-key')
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Report the same function name.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.adapter.requests).toHaveLength(2)
    expect(fixture.requests).toHaveLength(3)
  } finally { await fixture.close() }
})

it.each([{ disabled: true }, { rejectAll: true }])('allows the main model to run with no selected source %j', async (options) => {
  const fixture = await setup(options)
  try {
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.adapter.requests).toHaveLength(1)
    expect(fixture.adapter.requests[0]?.messages.filter(message => message.source?.kind === 'repository-exploration')).toHaveLength(0)
  } finally { await fixture.close() }
})

it('removes the pending per-Agent hook when the feature unloads', async () => {
  const fixture = await setup()
  try {
    await fixture.feature.dispose()
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(0)
    expect(fixture.adapter.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it('fails at load when the configured native credential is absent', async () => {
  await expect(setup({ missingCredential: true })).rejects.toThrow('Missing Jev credential environment variable')
})

it.each([{ withoutGit: true }, { modified: true }])('retains available source with explicit Git observations %j', async (options) => {
  const fixture = await setup(options)
  try {
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(3)
    const state = JSON.parse(fixture.requests[0]?.input ?? '{}') as { current_diff: { complete: boolean; text: string } }
    if (options.withoutGit) expect(state.current_diff.complete).toBe(false)
    else expect(state.current_diff.text).toContain('+    return value + 1')
    expect(fixture.adapter.requests[0]?.messages.filter(message => message.source?.kind === 'repository-exploration')).toHaveLength(1)
  } finally { await fixture.close() }
})

it('does not explore a delegated child or a resumed Agent announcement', async () => {
  const fixture = await setup()
  try {
    await fixture.ctx.serial(scopeTarget(fixture.agent, scopeOf(fixture.agent.ctx)), 'agent/created',
      { agent: fixture.agent, source: 'resume' })
    const { agent: child } = await fixture.ctx.agents.create({ sessionId: brandString<SessionId>('jev-plugin-child'),
      meta: { cwd: fixture.cwd, origin: 'subagent', delegationDepth: 1 }, agentOptions: { provider: 'fixture', model: 'main' } })
    child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await child.whenIdle()
    expect(fixture.requests).toHaveLength(0)
    expect(fixture.adapter.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it.each([true, false])('skips a prompt without ordinary user task text, foreignSource=%s', async (foreignSource) => {
  const fixture = await setup()
  try {
    fixture.agent.followup(createUserMessage({ source: foreignSource ? { kind: 'system-prompt' } : { kind: 'user' },
      content: [{ type: 'text', text: foreignSource ? 'Observe total.' : '   ' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(0)
  } finally { await fixture.close() }
})

it.each([false, true])('keeps an invalid text file explicit, binary=%s', async (binary) => {
  const fixture = await setup()
  try {
    await writeFile(join(fixture.cwd, 'src/total.py'), binary ? Buffer.from([0]) : Buffer.from([255]))
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    const runs = await readdir(fixture.config.auditDirectory)
    const result = JSON.parse(await readFile(join(fixture.config.auditDirectory, runs[0] ?? '', 'result.json'), 'utf8')) as {
      status: string
      unresolved: string[]
    }
    expect(result.status).toBe('partial')
    expect(result.unresolved).toContain('read:src/total.py')
    expect(fixture.adapter.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it('refuses repository traversal when the filesystem resolver reports an outside target', async () => {
  const fixture = await setup()
  try {
    const contains = vi.spyOn(fixture.ctx.fs, 'contains').mockReturnValue(false)
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(0)
    expect(fixture.adapter.requests).toHaveLength(1)
    contains.mockRestore()
  } finally { await fixture.close() }
})

it('excludes symbolic links while retaining ordinary source', async () => {
  const fixture = await setup()
  try {
    await symlink(join(fixture.cwd, 'src/total.py'), join(fixture.cwd, 'link.py'))
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(3)
    expect(fixture.requests.every(request => !request.input.includes('file:link.py'))).toBe(true)
  } finally { await fixture.close() }
})

it.each([34, 35, 80])('bounds combined Git metadata at %s bytes and reports partial changes', async (maxOutputBytes) => {
  const fixture = await setup({ modified: true, shellMaxOutputBytes: maxOutputBytes })
  try {
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    const state = JSON.parse(fixture.requests[0]?.input ?? '{}') as { current_diff: { complete: boolean; text: string } }
    expect(state.current_diff.complete).toBe(false)
    expect(Buffer.byteLength(state.current_diff.text)).toBeLessThanOrEqual(maxOutputBytes)
    expect(fixture.adapter.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it('preserves a failed status command as an unavailable change observation', async () => {
  const fixture = await setup()
  try {
    const resolve = fixture.ctx.shell.resolve.bind(fixture.ctx.shell)
    const interception = vi.spyOn(fixture.ctx.shell, 'resolve').mockImplementation(request => resolve({ ...request,
      command: request.command.includes(' status ') ? 'false' : request.command }))
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    const state = JSON.parse(fixture.requests[0]?.input ?? '{}') as { current_diff: { status: string; complete: boolean } }
    expect(state.current_diff).toMatchObject({ status: 'unavailable', complete: false })
    interception.mockRestore()
  } finally { await fixture.close() }
})

it('filters protected changes while preserving multiple ordinary diff paths', async () => {
  const fixture = await setup({ modified: true })
  try {
    await writeFile(join(fixture.cwd, '.env'), 'SECRET=before\n')
    await writeFile(join(fixture.cwd, "src/quoted'file.py"), 'value = 1\n')
    execFileSync('git', ['add', '.env', "src/quoted'file.py"], { cwd: fixture.cwd })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'other files'], { cwd: fixture.cwd })
    await writeFile(join(fixture.cwd, '.env'), 'SECRET=never-send-this\n')
    await writeFile(join(fixture.cwd, "src/quoted'file.py"), 'value = 2\n')
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await fixture.agent.whenIdle()
    expect(JSON.stringify(fixture.requests)).not.toContain('never-send-this')
    expect(JSON.stringify(fixture.requests)).toContain('+value = 2')
    expect(JSON.stringify(fixture.requests)).toContain('+    return value + 1')
  } finally { await fixture.close() }
})

it.each(['caller', 'feature'] as const)('drains a pending decision when %s cancels', async (owner) => {
  const fixture = await setup()
  const nativeStarted = Promise.withResolvers<undefined>()
  try {
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (!signal) throw new Error('Fixture decision must have a cancellation signal')
      signal.addEventListener('abort', () => { reject(new Error('Fixture decision cancelled')) }, { once: true })
      nativeStarted.resolve(undefined)
    }))
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate total.' }] }))
    await nativeStarted.promise
    if (owner === 'caller') fixture.agent.cancel({ kind: 'user' })
    else await fixture.feature.dispose()
    await fixture.agent.whenIdle()
    expect(fixture.adapter.requests).toHaveLength(owner === 'caller' ? 0 : 1)
    const runs = await readdir(fixture.config.auditDirectory)
    const result = JSON.parse(await readFile(join(fixture.config.auditDirectory, runs[0] ?? '', 'result.json'), 'utf8')) as {
      status: string
      stopReason: string
    }
    expect(result).toMatchObject({ status: 'partial', stopReason: 'cancelled' })
  } finally { await fixture.close() }
})

it('constructs raw task text from text blocks while leaving other content to the main model', async () => {
  const fixture = await setup()
  try {
    fixture.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'reasoning', text: 'Additional non-task block' }, { type: 'text', text: 'Locate total.' },
    ] }))
    await fixture.agent.whenIdle()
    expect(fixture.requests).toHaveLength(3)
    expect(JSON.parse(fixture.requests[0]?.input ?? '{}')).toMatchObject({ task: { raw: 'Locate total.' } })
  } finally { await fixture.close() }
})
