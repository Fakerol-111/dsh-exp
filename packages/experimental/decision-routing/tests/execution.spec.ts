/**
 * Minimal execution-label input: the Decision sees exactly the current
 * executor label, the reasoning of the response that produced the pending
 * batch, and the metadata of the settled and pending tool batches. Arguments,
 * patches, file bodies, shell scripts, task packages, and host judgments never
 * enter the state; the two labels stay anonymous.
 */

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import { resolveConfig, executionEnabled, type DecisionRoutingConfig } from '../src/config.ts'
import { REPOSITORY_SCOPE } from '../src/delegation.ts'
import {
  DEFAULT_EXECUTION_LABELS,
  EXECUTION_IDENTITY_PLACEHOLDER,
  EXECUTION_QUESTION,
  RECENT_REASONING_MAX_CHARS,
  anonymizeIdentity,
  boundReasoning,
  currentExecutorLabel,
  currentTask,
  executionPackage,
  executionQuestions,
  executionState,
  executionStateDigest,
  generationPackage,
  leaksIdentity,
  mapExecutionChoice,
  pendingBatch,
  pendingCall,
  pendingPaths,
  pendingToolMeta,
  settledToolMeta,
  type ExecutionStateInput,
  type PendingBatch,
  type PendingCall,
  type PendingCallRequest,
  type ToolMeta,
} from '../src/execution.ts'
import type { DecisionExecutionConfig } from '../src/types.ts'

const KEY_ENV = 'DECISION_ROUTING_EXECUTION_TEST_KEY'
const TASK = 'Fix the failing unit test.'
const EDIT_ARGS = { path: 'src/table.ts', old_string: 'a', new_string: 'b' }

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** Serialized UTF-8 size of one value. */
function bytesOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/** Base policy that enables only host execution routing. */
function baseConfig(execution: unknown = { mode: 'apply', maxDecisionsPerTask: 2 }): DecisionRoutingConfig {
  const section = execution as DecisionExecutionConfig | undefined
  return {
    enabled: true,
    mode: 'apply',
    stages: { taskStart: false, agentLoop: false },
    decision: {
      provider: 'alibaba',
      model: 'decision-model-preview',
      endpoint: 'https://example.invalid/compatible-mode/v1/systemone',
      apiKeyEnv: KEY_ENV,
      timeoutMs: 500,
    },
    effortSelection: 'off',
    modelSwitch: 'off',
    maxStateBytes: 4096,
    maxToolSummaryBytes: 512,
    delegation: {
      mode: 'apply',
      provider: 'spawn',
      candidates: [{ id: 'small', provider: 'cheap-provider', model: 'cheap-model' }],
    },
    ...section === undefined ? {} : { execution: section },
  }
}

/** One bounded call the host would submit. */
function callFor(request: Partial<PendingCallRequest> = {}, maxBytes = 4096): PendingCall {
  return pendingCall(undefined, {
    callId: request.callId ?? 'call-1',
    tool: request.tool ?? 'edit',
    arguments: 'arguments' in request ? request.arguments : EDIT_ARGS,
  }, maxBytes)
}

/** One bounded batch. */
function batchFor(calls: readonly PendingCall[] = [callFor()], complete = true): PendingBatch {
  return { calls, complete }
}

/** One tool metadata entry. */
function toolMeta(overrides: Partial<ToolMeta> = {}): ToolMeta {
  return { name: 'edit', paths: ['src/table.ts'], status: 'pending', ...overrides }
}

/** One minimal state input; overrides exercise individual facts. */
function stateFor(overrides: Partial<ExecutionStateInput> = {}): ExecutionStateInput {
  return {
    currentExecutor: 'strong',
    recentReasoning: 'Handle the empty input in the table parser.',
    recent: [],
    pending: [toolMeta()],
    identities: [],
    ...overrides,
  }
}

/** Create one real Session with a recorded task and workspace root. */
async function newSession(messages: readonly string[] = [TASK]): Promise<Session> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create()
  session.append('turn/start', { turn: 1 })
  for (const text of messages) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  return session
}

describe('executor identity anonymization', () => {
  it('replaces provider, model, candidate, and legacy option names with one placeholder', () => {
    const identities = ['base-provider', 'base-model', 'small', 'delegate:small', 'cheap-provider', 'cheap-model']
    const text = 'Run with base-provider/base-model, then delegate:small through cheap-model; keep BAKE_MODEL untouched.'
    const anonymized = anonymizeIdentity(text, identities)
    expect(anonymized).toContain(`${EXECUTION_IDENTITY_PLACEHOLDER}/`)
    expect(anonymized).not.toContain('base-model')
    expect(anonymized).not.toContain('delegate:small')
    expect(anonymized).not.toContain('cheap-model')
    // Unrelated source symbols and prose stay exactly as written.
    expect(anonymized).toContain('BAKE_MODEL untouched')
  })

  it('matches case-insensitively but not inside a longer identifier', () => {
    const anonymized = anonymizeIdentity('BASE-MODEL and base-model-x and base-model.', ['base-model'])
    expect(anonymized).toBe(`${EXECUTION_IDENTITY_PLACEHOLDER} and base-model-x and ${EXECUTION_IDENTITY_PLACEHOLDER}.`)
  })

  it('leaves an identity shorter than three characters untouched', () => {
    expect(anonymizeIdentity('ab and abc', ['ab'])).toBe('ab and abc')
  })

  it('detects a surviving identity and ignores tokens shorter than three characters', () => {
    expect(leaksIdentity('uses base-model', ['base-model'])).toBe(true)
    expect(leaksIdentity('uses [executor]', ['base-model'])).toBe(false)
    expect(leaksIdentity('uses ab', ['ab'])).toBe(false)
  })
})

describe('minimal native state', () => {
  it('carries exactly the three agreed fields and nothing else', () => {
    const built = executionState(stateFor(), 4096)
    expect(Object.keys(built.state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    const tools = built.state['tools'] as Record<string, unknown>
    expect(Object.keys(tools).sort()).toEqual(['pending', 'recent'])
    const pending = tools['pending'] as Record<string, unknown>[]
    expect(Object.keys(pending[0] ?? {}).sort()).toEqual(['name', 'path', 'status'])
    expect(built.redacted).toBe(false)
  })

  it('never carries arguments, patches, file bodies, task packages, scope, acceptance, or digests', () => {
    const pending = pendingBatch(undefined, {
      calls: [
        { callId: 'call-1', tool: 'edit', arguments: { path: 'src/table.ts', old_string: 'UNIQUE_OLD', new_string: 'UNIQUE_NEW' } },
        { callId: 'call-2', tool: 'write', arguments: { path: 'src/new.ts', content: 'UNIQUE_BODY' } },
        { callId: 'call-3', tool: 'apply_patch', arguments: { patch: '*** Update File: src/a.ts\n+UNIQUE_PATCH' } },
      ],
      complete: true,
    }, 4096)
    const built = executionState(stateFor({ pending: pendingToolMeta(pending.calls) }), 4096)
    const serialized = JSON.stringify(built.state)
    expect(serialized).not.toContain('UNIQUE_OLD')
    expect(serialized).not.toContain('UNIQUE_NEW')
    expect(serialized).not.toContain('UNIQUE_BODY')
    expect(serialized).not.toContain('UNIQUE_PATCH')
    for (const forbidden of [
      'old_string', 'new_string', 'content', 'patch', 'arguments', 'callId', 'digest', 'excerpt',
      'task', 'objective', 'requirements', 'observations', 'dependencies', 'unknowns',
      'currentChanges', 'allowedScope', 'acceptance', 'resources', 'stage', 'truncation',
    ]) {
      expect(serialized).not.toContain(`"${forbidden}"`)
    }
  })

  it('keeps the current executor label and no provider or model', () => {
    const strong = executionState(stateFor({ currentExecutor: 'strong' }), 4096)
    const cheap = executionState(stateFor({ currentExecutor: 'cheap' }), 4096)
    expect(strong.state['current_executor']).toBe('strong')
    expect(cheap.state['current_executor']).toBe('cheap')
    const serialized = JSON.stringify(cheap.state)
    expect(serialized).not.toContain('"provider"')
    expect(serialized).not.toContain('"model"')
    expect(serialized).not.toContain('"effort"')
    expect(serialized).not.toContain('"candidate"')
  })

  it('maps the running selection to the current executor label without hardcoding one', () => {
    const cheap = { provider: 'cheap-provider', model: 'cheap-model' }
    expect(currentExecutorLabel(cheap, cheap)).toBe('cheap')
    expect(currentExecutorLabel({ provider: 'parent-provider', model: 'parent-model' }, cheap)).toBe('strong')
    expect(currentExecutorLabel(undefined, cheap)).toBe('strong')
    expect(currentExecutorLabel({ provider: 'parent-provider', model: 'parent-model' }, undefined)).toBe('strong')
  })

  it('uses path for one target, paths for several, and omits both when none is declared', () => {
    const built = executionState(stateFor({
      pending: [
        toolMeta({ name: 'edit', paths: ['src/a.ts'] }),
        toolMeta({ name: 'read', paths: ['src/a.ts', 'src/b.ts'] }),
        toolMeta({ name: 'pwsh', paths: [] }),
      ],
    }), 4096)
    const pending = (built.state['tools'] as { pending: Record<string, unknown>[] }).pending
    expect(pending[0]).toEqual({ name: 'edit', path: 'src/a.ts', status: 'pending' })
    expect(pending[1]).toEqual({ name: 'read', paths: ['src/a.ts', 'src/b.ts'], status: 'pending' })
    expect(pending[2]).toEqual({ name: 'pwsh', status: 'pending' })
  })

  it('keeps the recent and pending order and states each status', () => {
    const built = executionState(stateFor({
      recent: [
        { name: 'read', paths: ['src/a.ts'], status: 'completed' },
        { name: 'edit', paths: ['src/b.ts'], status: 'failed' },
      ],
      pending: [
        { name: 'grep', paths: [], status: 'pending' },
        { name: 'write', paths: ['src/c.ts'], status: 'pending' },
      ],
    }), 4096)
    const tools = built.state['tools'] as { recent: Record<string, unknown>[]; pending: Record<string, unknown>[] }
    expect(tools.recent).toEqual([
      { name: 'read', path: 'src/a.ts', status: 'completed' },
      { name: 'edit', path: 'src/b.ts', status: 'failed' },
    ])
    expect(tools.pending.map(entry => entry['name'])).toEqual(['grep', 'write'])
    expect(tools.pending.every(entry => entry['status'] === 'pending')).toBe(true)
  })

  it('builds a minimal entry for a read, a search, a shell, an edit, and an unknown tool', () => {
    const pending = pendingBatch(undefined, {
      calls: [
        { callId: 'c1', tool: 'read', arguments: { path: 'src/a.ts' } },
        { callId: 'c2', tool: 'grep', arguments: { pattern: 'needle', path: 'src' } },
        { callId: 'c3', tool: 'pwsh', arguments: { command: 'git status --short' } },
        { callId: 'c4', tool: 'edit', arguments: { path: 'src/b.ts', old_string: 'a', new_string: 'b' } },
        { callId: 'c5', tool: 'mystery', arguments: { mode: 'other' } },
      ],
      complete: true,
    }, 4096)
    const built = executionState(stateFor({ pending: pendingToolMeta(pending.calls) }), 4096)
    const entries = (built.state['tools'] as { pending: Record<string, unknown>[] }).pending
    expect(entries).toEqual([
      { name: 'read', path: 'src/a.ts', status: 'pending' },
      { name: 'grep', path: 'src', status: 'pending' },
      { name: 'pwsh', status: 'pending' },
      { name: 'edit', path: 'src/b.ts', status: 'pending' },
      { name: 'mystery', status: 'pending' },
    ])
    // A shell command body never appears, and an unknown tool keeps name and status.
    expect(JSON.stringify(built.state)).not.toContain('git status')
  })

  it('keeps a structured subcommand and never a shell command body', () => {
    const pending = pendingBatch(undefined, {
      calls: [
        { callId: 'c1', tool: 'str_replace_editor', arguments: { command: 'view', path: 'src/a.ts' } },
        { callId: 'c2', tool: 'pwsh', arguments: { command: 'test' } },
      ],
      complete: true,
    }, 4096)
    const built = executionState(stateFor({ pending: pendingToolMeta(pending.calls) }), 4096)
    const entries = (built.state['tools'] as { pending: Record<string, unknown>[] }).pending
    expect(entries[0]).toEqual({ name: 'str_replace_editor', path: 'src/a.ts', operation: 'view', status: 'pending' })
    expect(entries[1]).toEqual({ name: 'pwsh', status: 'pending' })
  })

  it('serializes null when the response carried no reasoning', () => {
    const built = executionState(stateFor({ recentReasoning: null }), 4096)
    expect(built.state['recent_reasoning']).toBeNull()
    expect(built.state['current_executor']).toBe('strong')
    expect(built.state['tools']).toBeDefined()
  })

  it('keeps the original reasoning when it is short enough', () => {
    const reasoning = 'Spacing  and punctuation must stay exactly as written.'
    const built = executionState(stateFor({ recentReasoning: reasoning }), 4096)
    expect(built.state['recent_reasoning']).toBe(reasoning)
  })

  it('anonymizes an identity inside the reasoning, a path, and a tool name', () => {
    const built = executionState(stateFor({
      currentExecutor: 'strong',
      recentReasoning: 'Continue what cheap-model started.',
      pending: [toolMeta({ name: 'cheap-model', paths: ['src/cheap-model/editor.ts'] })],
      identities: ['cheap-model', 'cheap-provider'],
    }), 4096)
    const serialized = JSON.stringify(built.state)
    expect(serialized).not.toMatch(/cheap-model|cheap-provider/u)
    expect(serialized).toContain(EXECUTION_IDENTITY_PLACEHOLDER)
  })

  it('truncates long reasoning deterministically with an explicit marker', () => {
    const reasoning = `${'A'.repeat(4_000)}MIDDLE${'Z'.repeat(4_000)}`
    const first = executionState(stateFor({ recentReasoning: reasoning }), 65_536)
    const second = executionState(stateFor({ recentReasoning: reasoning }), 65_536)
    const value = first.state['recent_reasoning'] as string
    expect(value.length).toBeLessThanOrEqual(RECENT_REASONING_MAX_CHARS)
    expect(value).toContain('[truncated:')
    expect(value).toContain(`of ${String(reasoning.length)} chars`)
    expect(value.startsWith('A')).toBe(true)
    expect(value.endsWith('Z')).toBe(true)
    expect(value).not.toContain('MIDDLE')
    expect(second.state['recent_reasoning']).toBe(value)
    // Nothing was summarized or rewritten: the kept head and tail are verbatim.
    expect(value.slice(0, 100)).toBe(reasoning.slice(0, 100))
  })

  it('bounds the reasoning to the documented limit even when the budget is larger', () => {
    const reasoning = 'x'.repeat(10_000)
    expect(boundReasoning(reasoning, RECENT_REASONING_MAX_CHARS).length).toBeLessThanOrEqual(RECENT_REASONING_MAX_CHARS)
    const built = executionState(stateFor({ recentReasoning: reasoning }), 65_536)
    expect((built.state['recent_reasoning'] as string).length).toBeLessThanOrEqual(RECENT_REASONING_MAX_CHARS)
  })

  it('shrinks the reasoning first so a small budget still carries the three fields', () => {
    const built = executionState(stateFor({ recentReasoning: 'y'.repeat(10_000) }), 220)
    expect(bytesOf(built.state)).toBeLessThanOrEqual(220)
    expect(Object.keys(built.state).sort()).toEqual(['current_executor', 'recent_reasoning', 'tools'])
    expect(built.state['recent_reasoning']).toContain('[truncated:')
  })
})

describe('execution question and answer mapping', () => {
  it('submits only the two label criteria with the configured descriptions', () => {
    const labels = { strong: 'Keep it with the parent.', cheap: 'Hand it to the cheap executor.' }
    const questions = executionQuestions(labels)
    const question = questions[EXECUTION_QUESTION]
    expect(question?.type).toBe('choice')
    expect(question?.criteria).toEqual({ strong: 'Keep it with the parent.', cheap: 'Hand it to the cheap executor.' })
    expect(Object.keys(question?.criteria ?? {})).toEqual(['strong', 'cheap'])
  })

  it('names the three state inputs and weighs quality, handoff, verification, and rework', () => {
    const text = executionQuestions(DEFAULT_EXECUTION_LABELS)[EXECUTION_QUESTION]?.instructions ?? ''
    expect(text).toContain('current_executor')
    expect(text).toContain('recent_reasoning')
    expect(text).toContain('tools.recent')
    expect(text).toContain('tools.pending')
    expect(text).toContain('usually empty')
    expect(text).toContain('lower total cost')
    expect(text).toContain('quality')
    expect(text).toContain('handoff')
    expect(text).toContain('verification')
    expect(text).toContain('rework')
    expect(text).toContain('missing or null')
    expect(text).toContain('Neither label is preferred')
  })

  it('does not force one label or rewrite the native choice as a threshold', () => {
    const text = executionQuestions(DEFAULT_EXECUTION_LABELS)[EXECUTION_QUESTION]?.instructions ?? ''
    expect(text).not.toMatch(/must (?:choose|hand|delegate)|only when|prefer cheap|always cheap/iu)
    expect(text).not.toMatch(/probability|threshold|confidence/iu)
  })

  it('anonymizes label text that names a configured executor', () => {
    const questions = executionQuestions({ strong: 'Use base-model.', cheap: 'Use cheap-model.' }, ['base-model', 'cheap-model'])
    const criteria = questions[EXECUTION_QUESTION]?.criteria ?? {}
    expect(JSON.stringify(criteria)).not.toMatch(/base-model|cheap-model/u)
    expect(JSON.stringify(criteria)).toContain(EXECUTION_IDENTITY_PLACEHOLDER)
  })

  it('maps a valid label and ignores the presented probabilities', () => {
    const answer = (choice: string, probabilities: Record<string, number> = {}) => ({
      kind: 'success' as const,
      answers: {
        execution: { type: 'choice', choice, probabilities },
      },
    })
    expect(mapExecutionChoice(answer('cheap', { strong: 0.99, cheap: 0.01 }))).toEqual({ kind: 'label', label: 'cheap' })
    expect(mapExecutionChoice(answer('strong', { strong: 0.01, cheap: 0.99 }))).toEqual({ kind: 'label', label: 'strong' })
  })

  it('reports an unknown label, a missing answer, and a malformed answer as faults', () => {
    expect(mapExecutionChoice({ kind: 'success', answers: { execution: { type: 'choice', choice: 'moderate', probabilities: {} } } }))
      .toEqual({ kind: 'fault', reason: 'unknown_label' })
    expect(mapExecutionChoice({ kind: 'success', answers: {} }))
      .toEqual({ kind: 'fault', reason: 'missing_answer' })
    expect(mapExecutionChoice({ kind: 'success', answers: { execution: { type: 'choice', choice: 'cheap' } } }))
      .toEqual({ kind: 'fault', reason: 'wrong_type' })
  })
})

describe('pending batch bounding', () => {
  it('reads the declared path and resolves it against the workspace', () => {
    expect(pendingPaths('D:/ws', 'edit', { path: 'src/a.ts', old_string: 'a' })).toEqual(['src/a.ts'])
    expect(pendingPaths('D:/ws', 'write', { file_path: 'D:\\ws\\src\\b.ts' })).toEqual(['src/b.ts'])
  })

  it('reads every declared path, including a paths list', () => {
    expect(pendingPaths(undefined, 'read', { paths: ['src/a.ts', 'src/b.ts'] })).toEqual(['src/a.ts', 'src/b.ts'])
    expect(pendingPaths('C:/ws', 'read', { path: 'src/a.ts', paths: ['C:\\ws\\src\\b.ts'] })).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('reads the paths an apply_patch names in its own patch text', () => {
    const patch = ['*** Begin Patch', '*** Update File: src/a.ts', '*** Add File: src/b.ts', '*** End Patch'].join('\n')
    expect(pendingPaths(undefined, 'apply_patch', { patch })).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('reads the input form of a patch, ignores a non-text patch, and skips an empty file name', () => {
    const input = ['*** Update File: src/c.ts', '*** Delete File:  ', '*** Delete File: src/d.ts'].join('\n')
    expect(pendingPaths(undefined, 'apply_patch', { input })).toEqual(['src/c.ts', 'src/d.ts'])
    expect(pendingPaths(undefined, 'apply_patch', { patch: 7 })).toEqual([])
  })

  it('names no path for arguments that are not an object', () => {
    expect(pendingPaths(undefined, 'edit', 'raw text arguments')).toEqual([])
    expect(pendingPaths(undefined, 'edit', undefined)).toEqual([])
    expect(pendingPaths(undefined, 'pwsh', { command: 'git status' })).toEqual([])
  })

  it('keeps a call that names no path as an unscoped input fact', () => {
    const call = callFor({ tool: 'edit', arguments: { old_string: 'a' } })
    expect(call.paths).toEqual([])
    expect(call.summary).toBe('{"old_string":"a"}')
  })

  it('renders the complete arguments as one line and digests the complete form', () => {
    const call = callFor({ arguments: { path: 'src/a.ts', old_string: 'a\n b', new_string: 'c' } })
    const complete = JSON.stringify({ path: 'src/a.ts', old_string: 'a\n b', new_string: 'c' })
    expect(call.summary).toBe(complete)
    expect(call.paths).toEqual(['src/a.ts'])
    expect(call.truncated).toBe(false)
    expect(call.argumentsBytes).toBe(new TextEncoder().encode(complete).length)
    expect(call.argumentsDigest).toBe(createHash('sha256').update(complete).digest('hex'))
  })

  it('bounds oversized arguments with a head-and-tail excerpt that states the omission', () => {
    const complete = JSON.stringify({ path: 'src/a.ts', content: 'x'.repeat(2_000), tail: 'END' })
    const call = callFor({ tool: 'write', arguments: { path: 'src/a.ts', content: 'x'.repeat(2_000), tail: 'END' } }, 128)
    expect(call.truncated).toBe(true)
    expect(new TextEncoder().encode(call.summary).length).toBeLessThanOrEqual(128)
    expect(call.summary).toContain('bytes omitted')
    expect(call.summary).toContain('END')
    expect(call.argumentsBytes).toBe(new TextEncoder().encode(complete).length)
    expect(call.argumentsDigest).toBe(createHash('sha256').update(complete).digest('hex'))
    expect(call.argumentsDigest).not.toBe(createHash('sha256').update(call.summary).digest('hex'))
  })

  it('bounds every call of one batch and keeps its completeness fact', () => {
    const batch = pendingBatch(undefined, {
      calls: [
        { callId: 'call-1', tool: 'read', arguments: { file_path: 'notes.txt' } },
        { callId: 'call-2', tool: 'write', arguments: { file_path: 'notes.txt', content: 'x'.repeat(1_000) } },
      ],
      complete: false,
    }, 64)
    expect(batch.complete).toBe(false)
    expect(batch.calls.map(call => call.tool)).toEqual(['read', 'write'])
    expect(batch.calls[0]?.truncated).toBe(false)
    expect(batch.calls[1]?.truncated).toBe(true)
    expect(batch.calls[1]?.paths).toEqual(['notes.txt'])
  })
})

describe('settled tool metadata', () => {
  it('states completed and failed calls without their arguments or results', () => {
    expect(settledToolMeta([
      { tool: 'read', ok: true, paths: ['src/a.ts'] },
      { tool: 'edit', ok: false, paths: ['src/b.ts'], operation: 'str_replace' },
    ])).toEqual([
      { name: 'read', paths: ['src/a.ts'], status: 'completed' },
      { name: 'edit', paths: ['src/b.ts'], operation: 'str_replace', status: 'failed' },
    ])
  })
})

describe('state digest', () => {
  it('keeps one digest for one submitted state and forms another for changed work', () => {
    const first = executionState(stateFor(), 4096)
    const second = executionState(stateFor(), 4096)
    expect(executionStateDigest(first.state)).toBe(executionStateDigest(second.state))
    const changed = executionState(stateFor({ pending: [toolMeta({ paths: ['src/other.ts'] })] }), 4096)
    expect(executionStateDigest(changed.state)).not.toBe(executionStateDigest(first.state))
  })
})

describe('cheap executor package', () => {
  it('states the pending operation, the scope, the settled facts, and its stop condition', () => {
    const built = executionPackage({
      recentReasoning: 'Fix the empty input in the table parser.',
      recent: [{ name: 'read', paths: ['src/table.ts'], status: 'completed' }],
      batch: batchFor(),
    })
    expect(built.scopePrefixes).toEqual(['src/table.ts'])
    expect(built.request.scope).toBe('src/table.ts')
    expect(built.request.goal).toContain('Fix the empty input in the table parser.')
    expect(built.request.goal).toContain('pending edit operation')
    expect(built.request.goal).toContain('not executed yet')
    expect(built.request.direction).toContain('old_string')
    expect(built.request.facts).toContain('read src/table.ts: completed')
    expect(built.request.acceptance).toBe('')
    expect(built.request.stopIf).not.toBe('')
  })

  it('states that no prior evidence exists when the settled batch is empty', () => {
    const built = executionPackage({ recentReasoning: null, recent: [], batch: batchFor() })
    expect(built.request.facts).toBe('No prior tool evidence is available; inspect the allowed paths first.')
    expect(built.request.goal).toContain('the parent did not run')
  })

  it('does not anonymize the executor package the child receives', () => {
    const built = executionPackage({
      recentReasoning: 'Reuse what base-model built.',
      recent: [{ name: 'read', paths: ['src/table.ts'], status: 'completed' }],
      batch: batchFor(),
    })
    expect(built.request.goal).toContain('base-model')
  })

  it('carries every call of the batch and its own scope', () => {
    const built = executionPackage({
      recentReasoning: null,
      recent: [],
      batch: batchFor([
        callFor({ callId: 'call-1', tool: 'read', arguments: { file_path: 'notes.txt' } }),
        callFor({ callId: 'call-2', tool: 'write', arguments: { file_path: 'notes.txt', content: 'x' } }),
      ]),
    })
    expect(built.scopePrefixes).toEqual(['notes.txt'])
    expect(built.request.goal).toContain('pending read, write operations on notes.txt')
    expect(built.request.direction.split('\n').filter(line => line.startsWith('- '))).toHaveLength(2)
  })

  it('names an unknown scope without inventing one', () => {
    const built = executionPackage({
      recentReasoning: null,
      recent: [],
      batch: batchFor([callFor({ tool: 'write', arguments: { content: 'x' } })]),
    })
    expect(built.scopePrefixes).toEqual([REPOSITORY_SCOPE])
    expect(built.request.scope).toContain('the whole repository is in scope')
  })

  it('states that a truncated argument is an excerpt, never the complete operation', () => {
    const built = executionPackage({
      recentReasoning: 'Write the note.',
      recent: [],
      batch: batchFor([callFor({ tool: 'write', arguments: { path: 'notes.txt', content: 'x'.repeat(500) } }, 64)]),
    })
    expect(built.request.direction).toContain('excerpt only')
    expect(built.request.direction).toContain('not the complete arguments')
  })
})

describe('execution context helpers', () => {
  it('reads the claimed step message as the task, falling back past an empty one', async () => {
    const session = await newSession()
    expect(currentTask(session, [createUserMessage({
      content: [{ type: 'text', text: TASK }],
      source: { kind: 'user' },
    })])).toBe(TASK)
    expect(currentTask(session, [createUserMessage({ content: [], source: { kind: 'user' } })])).toBe(TASK)
    // A newest derived user message with no text is skipped, not returned.
    session.append('user/message', createUserMessage({ content: [], source: { kind: 'user' } }), { surfaceOp: 'append' })
    expect(currentTask(session, [])).toBe(TASK)
  })
})

describe('configuration isolation', () => {
  it('leaves execution routing off when its mode is off or absent', () => {
    expect(resolveConfig(baseConfig({ mode: 'off' })).execution).toBeUndefined()
    const { execution: _omitted, ...withoutExecution } = baseConfig()
    expect(resolveConfig(withoutExecution).execution).toBeUndefined()
    expect(executionEnabled(resolveConfig(baseConfig()))).toBe(true)
  })

  it('requires enabled routing for an execution mode', () => {
    expect(() => resolveConfig({ ...baseConfig(), enabled: false })).toThrow(/execution\.mode requires enabled routing/u)
  })

  it('rejects every legacy stage and feature that would ask about the same work', () => {
    expect(() => resolveConfig({ ...baseConfig(), stages: { taskStart: true, agentLoop: false } }))
      .toThrow(/stages\.taskStart: false/u)
    expect(() => resolveConfig({ ...baseConfig(), stages: { taskStart: false, agentLoop: true } }))
      .toThrow(/stages\.agentLoop: false/u)
    expect(() => resolveConfig({ ...baseConfig(), effortSelection: 'apply' })).toThrow(/effortSelection: off/u)
    expect(() => resolveConfig({ ...baseConfig(), modelSwitch: 'apply' })).toThrow(/modelSwitch: off/u)
  })

  it('requires one cheap executor and an explicit decision budget', () => {
    const { delegation: _noDelegation, ...withoutDelegation } = baseConfig()
    expect(() => resolveConfig(withoutDelegation))
      .toThrow(/requires delegation\.provider/u)
    expect(() => resolveConfig({
      ...baseConfig(),
      delegation: {
        mode: 'apply',
        provider: 'spawn',
        candidates: [
          { id: 'small', provider: 'cheap-provider', model: 'cheap-model' },
          { id: 'other', provider: 'cheap-provider', model: 'other-model' },
        ],
      },
    })).toThrow(/exactly one delegation candidate/u)
    expect(() => resolveConfig(baseConfig({ mode: 'apply' })))
      .toThrow(/maxDecisionsPerTask is required/u)
  })

  it('requires the observation budget that bounds the cheap package excerpt', () => {
    const { maxToolSummaryBytes: _noSummary, ...withoutSummary } = baseConfig()
    expect(() => resolveConfig(withoutSummary))
      .toThrow(/maxToolSummaryBytes is required/u)
  })

  it('fills the documented label defaults and keeps the audit path', () => {
    const resolved = resolveConfig(baseConfig({ mode: 'apply', maxDecisionsPerTask: 3, auditPath: ' audit.jsonl ' }))
    expect(resolved.execution).toMatchObject({
      mode: 'apply',
      trigger: 'pre_generation',
      maxDecisionsPerTask: 3,
      cooldownSteps: 0,
      labels: DEFAULT_EXECUTION_LABELS,
      auditPath: 'audit.jsonl',
    })
  })

  it('rejects label text that names the configured executor', () => {
    expect(() => resolveConfig(baseConfig({
      mode: 'apply',
      maxDecisionsPerTask: 1,
      labels: { cheap: 'Use cheap-model for this.' },
    }))).toThrow(/must not name the configured executor/u)
  })

  it('rejects a non-positive decision budget and a negative cooldown', () => {
    expect(() => resolveConfig(baseConfig({ mode: 'apply', maxDecisionsPerTask: 0 })))
      .toThrow(/maxDecisionsPerTask must be a positive integer/u)
    expect(() => resolveConfig(baseConfig({ mode: 'apply', maxDecisionsPerTask: 1, cooldownSteps: -1 })))
      .toThrow(/cooldownSteps must be a non-negative integer/u)
  })
})

describe('generationPackage', () => {
  const settled: ToolMeta[] = [
    { name: 'read', paths: ['src/a.ts'], status: 'completed' },
    { name: 'pwsh', operation: 'run', paths: [], status: 'failed' },
  ]

  it('carries the task, the latest reasoning, the settled evidence, and the workspace state', () => {
    const built = generationPackage({
      task: TASK,
      recentReasoning: 'The bug is in FetchBodyUtility.',
      lastAssistant: 'I will inspect the fetch body utility.',
      recent: settled,
      changedFiles: ['src/partial.ts'],
      step: 3,
    })
    expect(built.request.goal).toContain('before parent step 3')
    expect(built.request.facts).toContain(TASK)
    expect(built.request.facts).toContain('The bug is in FetchBodyUtility.')
    expect(built.request.facts).toContain('I will inspect the fetch body utility.')
    expect(built.request.facts).toContain('read src/a.ts: completed')
    expect(built.request.facts).toContain('pwsh run: failed')
    expect(built.request.facts).toContain('Already changed files: src/partial.ts')
    expect(built.request.acceptance).toBe('')
    expect(built.scopePrefixes).toEqual([REPOSITORY_SCOPE])
  })

  it('states absent reasoning and absent evidence instead of inventing them', () => {
    const built = generationPackage({
      task: TASK,
      recentReasoning: null,
      lastAssistant: '',
      recent: [],
      changedFiles: [],
      step: 1,
    })
    expect(built.request.facts).toContain("Parent's latest completed reasoning:\nnone")
    expect(built.request.facts).toContain('Settled tool operations: none yet.')
    expect(built.request.facts).toContain('Already changed files: none')
  })

  it('bounds an oversized task deterministically', () => {
    const built = generationPackage({
      task: 'x'.repeat(7_000),
      recentReasoning: null,
      lastAssistant: '',
      recent: [],
      changedFiles: [],
      step: 1,
    })
    expect(built.request.facts).toContain('task truncated at 6000 chars')
  })
})
