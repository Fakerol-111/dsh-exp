import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { DelegationController, delegationOptionKey, parseDelegationOption } from '../src/delegation.ts'
import type { ResolvedDelegationConfig } from '../src/config.ts'
import type { SessionSignals } from '../src/signals.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const intent = 'Work intent: goal update the parser; scope src/parser.ts; expected result patch; acceptance node -e "process.exit(0)"'

function config(overrides: Partial<ResolvedDelegationConfig> = {}): ResolvedDelegationConfig {
  return {
    mode: 'apply', provider: 'spawn', maxPerTask: 1, offerAfterToolBatches: 1,
    timeoutMs: 60_000, acceptanceTimeoutMs: 10_000,
    candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
    auditPath: undefined,
    recovery: { enabled: false, maxAttempts: 1, totalTokenBudget: undefined, totalTimeoutMs: 60_000, artifactDir: undefined },
    ...overrides,
  }
}

function signals(lastAssistant = intent): SessionSignals {
  return {
    turn: 1, step: 2, batches: [{ step: 1, outcomes: [{ tool: 'read', ok: true }] }],
    changedFiles: ['src/existing.ts'], plan: [], planStep: 0, lastAssistant, claimStep: 1,
    lastTestOutcome: undefined, lastError: undefined, repeatedErrors: 0,
  }
}

function harness(
  startActivation: (spec: Record<string, unknown>) => Promise<{
    childId: string
    result: Promise<{ output: readonly ContentBlock[]; stopReason: string; diagnostic?: string }>
    dispose(): Promise<void>
  }>,
  overrides: Partial<ResolvedDelegationConfig> = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), 'decision-routing-segment-'))
  roots.push(cwd)
  const appended: unknown[] = []
  const session = { header: { cwd }, append: (...args: unknown[]) => { appended.push(args) } }
  const agent = { id: 'parent', session } as unknown as Agent
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const ctx = {
    on: (name: string, handler: (...args: unknown[]) => void) => {
      const registered = listeners.get(name) ?? []
      registered.push(handler)
      listeners.set(name, registered)
      return () => {
        const index = registered.indexOf(handler)
        if (index >= 0) registered.splice(index, 1)
      }
    },
    get: (key: string) => key === 'subagents' ? { startActivation } : undefined,
  } as unknown as Context
  /** Deliver one Host event to the controller's listeners. */
  const emit = (name: string, ...args: unknown[]): void => {
    for (const handler of listeners.get(name) ?? []) handler(...args)
  }
  return { cwd, appended, session: agent.session, agent, emit, controller: new DelegationController(ctx, config(overrides)) }
}

describe('delegation options', () => {
  it('uses one candidate key and requires a declared work intent with acceptance', () => {
    expect(delegationOptionKey('flash')).toBe('delegate:flash')
    expect(parseDelegationOption('delegate:flash')).toEqual({ candidateId: 'flash' })
    expect(parseDelegationOption('delegate:task:flash')).toBeUndefined()
    const { session, controller } = harness(async () => { throw new Error('not used') })
    expect(controller.available(session, signals('ordinary assistant text'))).toHaveLength(0)
    expect(controller.available(session, signals(intent.replace('acceptance node -e "process.exit(0)"', 'acceptance unknown')))).toHaveLength(0)
    expect(controller.available(session, signals())).toEqual([
      expect.objectContaining({ optionKey: 'delegate:flash' }),
    ])
  })
})

describe('shared workspace execution', () => {
  it('stops and rolls back only the selected child after its second schema rejection without running acceptance', async () => {
    let disposed = false
    let selectedChildId = ''
    const child = Promise.withResolvers<{ output: readonly ContentBlock[]; stopReason: string }>()
    const h = harness(async (spec) => {
      selectedChildId = String(spec['childId'])
      writeFileSync(join(h.cwd, 'partial.txt'), 'partial\n')
      return {
        childId: selectedChildId, result: child.promise,
        dispose: async () => { disposed = true; child.resolve({ output: [], stopReason: 'cancelled' }) },
      }
    }, { maxToolArgumentErrors: 2 })
    const command = 'node -e "require(\'node:fs\').writeFileSync(\'acceptance-ran\', \'yes\')"'
    const declared = `Work intent: goal edit partial.txt; scope partial.txt; expected result patch; acceptance ${command}`
    const option = h.controller.available(h.session, signals(declared))[0]!
    let settled = false
    const task = h.controller.spawn(h.agent, option, 'd-budget', 1, 2, new AbortController().signal,
      'clear', declared, [], 'inline').then((value) => { settled = true; return value })
    await Promise.resolve()
    const event = { type: 'tool/result', data: { error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } }
    h.emit('session/event', { id: 'unrelated-child' }, event)
    h.emit('session/event', { id: selectedChildId }, event)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(disposed).toBe(false)
    h.emit('session/event', { id: selectedChildId }, event)
    const outcome = await task
    expect(disposed).toBe(true)
    expect(existsSync(join(h.cwd, 'partial.txt'))).toBe(false)
    expect(existsSync(join(h.cwd, 'acceptance-ran'))).toBe(false)
    expect(outcome.notice).toContain('tool_argument_error_limit')
    expect(outcome.notice).toContain('未执行')
  })

  it('allows one schema correction before a verified child result', async () => {
    let selectedChildId = ''
    const child = Promise.withResolvers<{ output: readonly ContentBlock[]; stopReason: string }>()
    const h = harness(async (spec) => {
      selectedChildId = String(spec['childId'])
      return { childId: selectedChildId, result: child.promise, dispose: async () => {} }
    }, { maxToolArgumentErrors: 2 })
    const option = h.controller.available(h.session, signals())[0]!
    const task = h.controller.spawn(h.agent, option, 'd-repair', 1, 2, new AbortController().signal,
      'clear', intent, [], 'inline')
    await Promise.resolve()
    h.emit('session/event', { id: selectedChildId },
      { type: 'tool/result', data: { error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })
    writeFileSync(join(h.cwd, 'fixed.txt'), 'fixed\n')
    child.resolve({ output: [{ type: 'text', text: 'corrected arguments and wrote fixed.txt' }], stopReason: 'completed' })
    const outcome = await task
    expect(existsSync(join(h.cwd, 'fixed.txt'))).toBe(true)
    expect(outcome.notice).toContain('已经完成')
  })


  it('holds completion until the child and acceptance settle, then appends one stale-read message', async () => {
    let resolveChild!: (result: { output: readonly ContentBlock[]; stopReason: string }) => void
    let specSeen: Record<string, unknown> | undefined
    const h = harness(async (spec) => {
      specSeen = spec
      expect(spec.cwd).toBe(h.cwd)
      writeFileSync(join(h.cwd, 'src', 'parser.ts'), 'export const fixed = true\n')
      return {
        childId: 'private-child',
        result: new Promise((resolve) => { resolveChild = resolve }),
        dispose: async () => undefined,
      }
    })
    mkdirSync(join(h.cwd, 'src'))
    const option = h.controller.available(h.session, signals())[0]!
    let done = false
    const task = h.controller.spawn(h.agent, option, 'd-1', 1, 2, new AbortController().signal, 'clear', intent, ['src/existing.ts'])
      .then((value) => { done = true; return value })
    await Promise.resolve()
    expect(done).toBe(false)
    resolveChild({ output: [{ type: 'text', text: 'Updated parser and added regression coverage.' }], stopReason: 'completed' })
    const outcome = await task
    expect(outcome.status).toBe('completed')
    expect(done).toBe(true)
    expect(specSeen).toMatchObject({ delivery: 'caller', privateFromParent: true, cwd: h.cwd })
    expect(JSON.stringify(specSeen?.['prompt'])).toContain('Already changed files: src/existing.ts')
    expect(readFileSync(join(h.cwd, 'src', 'parser.ts'), 'utf8')).toContain('fixed')
    expect(existsSync(join(h.cwd, '.dsh-delegation'))).toBe(false)
    // The segment finishes between steps, so the notice waits for its step.
    expect(h.appended).toHaveLength(0)
    h.emit('session/event', h.session, { type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(1)
    const message = JSON.stringify(h.appended[0])
    expect(message).toContain('你声明的那段工作已经完成。')
    expect(message).toContain('这段工作不要重复。')
    expect(message).toContain('编辑前重新读取。')
    expect(message).not.toContain('apply-patch')
  })

  it('states the configured one-call edit limit in the worker brief', async () => {
    let seen: Record<string, unknown> | undefined
    const h = harness(async (spec) => {
      seen = spec
      return {
        childId: 'private-child',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => undefined,
      }
    }, { editLimit: 2_000 })
    const option = h.controller.available(h.session, signals())[0]!
    await h.controller.spawn(h.agent, option, 'd-2', 1, 2, new AbortController().signal, 'clear', intent)
    const prompt = String(JSON.stringify(seen?.['prompt']))
    expect(prompt).toContain('at most 2000 characters')
    expect(prompt).toContain('Split a larger change into several sequential calls')
  })

  it('rolls back only files in the child changeset when acceptance fails', async () => {
    const h = harness(async () => {
      writeFileSync(join(h.cwd, 'src', 'parser.ts'), 'broken\n')
      writeFileSync(join(h.cwd, 'src', 'new.ts'), 'new\n')
      return {
        childId: 'private-child',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => undefined,
      }
    })
    mkdirSync(join(h.cwd, 'src'))
    writeFileSync(join(h.cwd, 'src', 'parser.ts'), 'before\n')
    writeFileSync(join(h.cwd, 'user-change.txt'), 'keep me\n')
    const failingIntent = intent.replace('process.exit(0)', 'process.exit(3)')
    const option = h.controller.available(h.session, signals(failingIntent))[0]!
    const outcome = await h.controller.spawn(h.agent, option, 'd-1', 1, 2, new AbortController().signal, 'clear', failingIntent)
    expect(outcome.status).toBe('completed')
    expect(readFileSync(join(h.cwd, 'src', 'parser.ts'), 'utf8')).toBe('before\n')
    expect(existsSync(join(h.cwd, 'src', 'new.ts'))).toBe(false)
    expect(readFileSync(join(h.cwd, 'user-change.txt'), 'utf8')).toBe('keep me\n')
    expect(h.appended).toHaveLength(0)
    h.emit('session/event', h.session, { type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(1)
    const message = JSON.stringify(h.appended[0])
    expect(message).toContain('你声明的那段工作没有做成')
    expect(message).toContain('已回滚本次改动')
    expect(message).toContain('现在由你自己来完成这段工作。')
  })

  it('stops a timed-out child, rolls back its changes, and hands the segment back', async () => {
    let disposed = 0
    const h = harness(async () => {
      writeFileSync(join(h.cwd, 'partial.txt'), 'partial\n')
      return { childId: 'private-child', result: new Promise(() => undefined), dispose: async () => { disposed += 1 } }
    }, { timeoutMs: 25 })
    const option = h.controller.available(h.session, signals())[0]!
    const outcome = await h.controller.spawn(h.agent, option, 'd-1', 1, 2, new AbortController().signal, 'clear', intent)
    expect(outcome.status).toBe('completed')
    expect(disposed).toBe(1)
    expect(existsSync(join(h.cwd, 'partial.txt'))).toBe(false)
    expect(h.appended).toHaveLength(0)
    h.emit('session/event', h.session, { type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(JSON.stringify(h.appended[0])).toContain('小模型执行超时')
  }, 3_000)
})
