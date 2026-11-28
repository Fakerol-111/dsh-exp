/**
 * Anonymized execution-label input: the Decision sees only the `strong` and
 * `cheap` labels, while the host keeps the real executor identity, the evidence
 * digest, and the configuration isolation that makes each path exclusive.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import { resolveConfig, executionEnabled, type DecisionRoutingConfig } from '../src/config.ts'
import {
  DEFAULT_EXECUTION_LABELS,
  EXECUTION_IDENTITY_PLACEHOLDER,
  EXECUTION_QUESTION,
  anonymizeIdentity,
  collectExecutionEvidence,
  currentTask,
  executionEvidenceDigest,
  executionPackage,
  executionQuestions,
  executionState,
  leaksIdentity,
  mapExecutionChoice,
  pendingPaths,
  pendingWork,
  type ExecutionEvidence,
} from '../src/execution.ts'
import type { SessionSignals } from '../src/signals.ts'
import type { DecisionExecutionConfig } from '../src/types.ts'

const KEY_ENV = 'DECISION_ROUTING_EXECUTION_TEST_KEY'
const TASK = 'Fix the failing unit test.'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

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

/** One complete evidence record; overrides exercise individual fields. */
function evidenceFor(overrides: Partial<ExecutionEvidence> = {}): ExecutionEvidence {
  return {
    task: TASK,
    objective: 'Handle the empty input in the table parser.',
    objectiveSource: 'assistant_statement',
    requirements: [],
    observations: [{ source: 'read src/table.ts', fact: 'ok' }],
    dependencies: ['src/table.ts'],
    unknowns: ['no public check command was declared for this work'],
    currentChanges: [],
    allowedScope: ['src/table.ts'],
    acceptance: {
      command: undefined,
      source: 'none',
      coverage: 'No command was declared, so the host can verify only scope and settlement.',
    },
    pending: {
      tool: 'edit',
      paths: ['src/table.ts'],
      summary: '{"path":"src/table.ts","old_string":"a","new_string":"b"}',
      argumentsDigest: 'arguments-digest',
    },
    resources: { remainingSegments: 1, remainingDecisions: 1 },
    identities: ['base-provider', 'base-model', 'small', 'delegate:small', 'cheap-provider', 'cheap-model'],
    ...overrides,
  }
}

/** Empty tracked facts for one synthetic step. */
function signalsFor(overrides: Partial<SessionSignals> = {}): SessionSignals {
  return {
    turn: 1,
    step: 2,
    batches: [],
    changedFiles: [],
    plan: [],
    planStep: 0,
    lastAssistant: '',
    lastReasoning: '',
    claimStep: 0,
    lastTestOutcome: undefined,
    lastError: undefined,
    repeatedErrors: 0,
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
    const text = 'Run with base-provider/base-model, then delegate:small through cheap-model; keep BAKE_MODEL untouched.'
    const anonymized = anonymizeIdentity(text, evidenceFor().identities)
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

describe('anonymized native state', () => {
  it('carries the documented fields and no executor identity', () => {
    const built = executionState(evidenceFor(), 4096)
    expect(built.kind).toBe('ready')
    if (built.kind !== 'ready') return
    expect(Object.keys(built.state).sort()).toEqual([
      'acceptance',
      'allowedScope',
      'currentChanges',
      'dependencies',
      'objective',
      'objectiveSource',
      'observations',
      'pendingWork',
      'requirements',
      'resources',
      'stage',
      'task',
      'unknowns',
    ])
    const serialized = JSON.stringify(built.state)
    expect(serialized).not.toMatch(/base-provider|base-model|cheap-provider|cheap-model|delegate:/u)
    expect(serialized).not.toContain('"baseline"')
    expect(serialized).not.toContain('"provider"')
    expect(serialized).not.toContain('"model"')
    expect(serialized).not.toContain('"effort"')
    expect(serialized).not.toContain('"criteria"')
    expect(leaksIdentity(serialized, evidenceFor().identities)).toBe(false)
  })

  it('anonymizes an identity written inside the task and inside free text facts', () => {
    const built = executionState(evidenceFor({
      task: 'Ask base-model to fix it.',
      objective: 'Continue what cheap-model started.',
      requirements: ['Do not switch to cheap-provider again.'],
      observations: [{ source: 'read src/table.ts', fact: 'error from base-model' }],
    }), 4096)
    expect(built.kind).toBe('ready')
    if (built.kind !== 'ready') return
    const serialized = JSON.stringify(built.state)
    expect(serialized).not.toMatch(/base-model|cheap-model|cheap-provider/u)
    expect(serialized).toContain(EXECUTION_IDENTITY_PLACEHOLDER)
  })

  it('anonymizes a declared acceptance command', () => {
    const built = executionState(evidenceFor({
      acceptance: { command: 'run base-model check', source: 'parent_declaration', coverage: 'one command' },
    }), 4096)
    if (built.kind !== 'ready') throw new Error('expected a state')
    expect(built.state['acceptance']).toMatchObject({ command: `run ${EXECUTION_IDENTITY_PLACEHOLDER} check` })
  })

  it('omits an undeclared acceptance command instead of inventing one', () => {
    const built = executionState(evidenceFor(), 4096)
    if (built.kind !== 'ready') throw new Error('expected a state')
    expect(built.state['acceptance']).toMatchObject({ command: null, source: 'none' })
  })

  it('reports state_too_large when the fixed facts alone exceed the budget', () => {
    const built = executionState(evidenceFor(), 8)
    expect(built).toEqual({ kind: 'unavailable', reason: 'state_too_large' })
  })

  it('refuses a state in which a configured identity is also a structural value', () => {
    const built = executionState(evidenceFor({
      identities: ['write'],
      pending: {
        tool: 'write',
        paths: ['src/table.ts'],
        summary: '{"path":"src/table.ts"}',
        argumentsDigest: 'digest',
      },
    }), 4096)
    expect(built).toEqual({ kind: 'unavailable', reason: 'identity_leak' })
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

  it('asks a symmetric cost-and-quality question without biasing one label', () => {
    const text = executionQuestions(DEFAULT_EXECUTION_LABELS)[EXECUTION_QUESTION]?.instructions ?? ''
    expect(text).toContain('lower total cost')
    expect(text).toContain('handoff and verification overhead')
    expect(text).toContain('review, repair, or redo')
    expect(text).toContain('Neither executor has been measured here')
    expect(text).not.toMatch(/continue only|only when|delegate only|must hand off/iu)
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

describe('evidence and deduplication', () => {
  it('keeps one digest for the same work and evidence', () => {
    expect(executionEvidenceDigest(evidenceFor())).toBe(executionEvidenceDigest(evidenceFor()))
  })

  it('keeps the digest stable when only an outcome detail changes', () => {
    const changed = evidenceFor({ observations: [{ source: 'read src/table.ts', fact: 'error ENOENT' }] })
    expect(executionEvidenceDigest(changed)).toBe(executionEvidenceDigest(evidenceFor()))
  })

  it('forms a new digest for a new pending operation, scope, changed file, or dependency', () => {
    const base = executionEvidenceDigest(evidenceFor())
    expect(executionEvidenceDigest(evidenceFor({
      pending: { tool: 'edit', paths: ['src/table.ts'], summary: 'other', argumentsDigest: 'other-digest' },
    }))).not.toBe(base)
    expect(executionEvidenceDigest(evidenceFor({ allowedScope: ['src/other.ts'] }))).not.toBe(base)
    expect(executionEvidenceDigest(evidenceFor({ currentChanges: ['src/table.ts'] }))).not.toBe(base)
    expect(executionEvidenceDigest(evidenceFor({ dependencies: ['src/table.ts', 'src/b.ts'] }))).not.toBe(base)
  })
})

describe('evidence collection', () => {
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

  it('keeps no observation when the budget cannot hold any bytes', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({ lastAssistant: 'Fix the parser.' }),
      pending: evidenceFor().pending,
      observationBytes: 1,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.observations).toEqual([])
  })

  it('ignores a test outcome without counts when no test failed', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the parser.',
        lastTestOutcome: { tool: 'bash', ok: true, commandClass: 'test' },
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.unknowns).toEqual(['no public check command was declared for this work'])
  })

  it('declares no acceptance for an intent line without a command', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({ lastAssistant: 'Work intent: goal fix it; acceptance' }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.acceptance.command).toBeUndefined()
  })

  it('keeps no observation when the summary budget cannot hold one', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the parser.',
        batches: [{
          step: 1,
          outcomes: [{
            tool: 'bash',
            ok: true,
            commandClass: 'test',
            tests: { passed: 2, failed: 1 },
          }],
        }],
      }),
      pending: evidenceFor().pending,
      observationBytes: 2,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.observations).toEqual([])
  })

  it('keeps only the newest observations that fit the budget', async () => {
    const session = await newSession()
    const outcome = (tool: string) => ({ tool, ok: true, path: `src/${tool}.ts` })
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the parser.',
        batches: [{ step: 1, outcomes: [outcome('read'), outcome('grep'), outcome('find')] }],
      }),
      pending: evidenceFor().pending,
      observationBytes: 60,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.observations.length).toBeGreaterThan(0)
    expect(collected.evidence.observations.length).toBeLessThan(3)
  })

  it('names a shell outcome by command class and reports its test counts', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Run the suite.',
        batches: [{ step: 1, outcomes: [{ tool: 'bash', ok: true, commandClass: 'test', tests: { passed: 4, failed: 0 } }] }],
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.observations[0]).toEqual({ source: 'bash test', fact: 'ok; 4 passed 0 failed' })
  })

  it('trims the sentence terminator from a declared acceptance command', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({ lastAssistant: 'Work intent: goal fix it; acceptance node --test a.test.js。' }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.acceptance.command).toBe('node --test a.test.js')
  })

  it('prefers the in-progress plan item as the objective', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Work intent: goal something else; acceptance unknown',
        plan: [{ content: 'Fix the parser', status: 'in_progress' }],
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: evidenceFor().identities,
    })
    expect(collected.kind).toBe('ready')
    if (collected.kind !== 'ready') return
    expect(collected.evidence.objective).toBe('Fix the parser')
    expect(collected.evidence.objectiveSource).toBe('todo_plan')
  })

  it('keeps the parent on its own work when nothing states a goal', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor(),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    expect(collected).toEqual({ kind: 'insufficient', reason: 'no_objective' })
  })

  it('takes the goal from the parent reasoning when it writes no visible text', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({ lastReasoning: 'Make pending body reads reject with an AbortError on shutdown.' }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.objective).toBe('Make pending body reads reject with an AbortError on shutdown.')
    expect(collected.evidence.objectiveSource).toBe('assistant_reasoning')
  })

  it('prefers visible text over reasoning for the goal', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the shutdown race in Response.',
        lastReasoning: 'An earlier plan that the visible answer replaced.',
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.objective).toBe('Fix the shutdown race in Response.')
    expect(collected.evidence.objectiveSource).toBe('assistant_statement')
  })

  it('prefers an in-progress plan item over visible text and reasoning', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the shutdown race in Response.',
        lastReasoning: 'An earlier plan that the visible answer replaced.',
        plan: [{ content: 'Make formData() abort', status: 'in_progress' }],
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.objective).toBe('Make formData() abort')
    expect(collected.evidence.objectiveSource).toBe('todo_plan')
  })

  it('keeps the newest user text as the task and the other user text as requirements', async () => {
    const session = await newSession([TASK, 'Keep the public API unchanged.'])
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({ lastAssistant: 'Update the parser.' }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 1,
      remainingDecisions: 2,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.task).toBe('Keep the public API unchanged.')
    expect(collected.evidence.requirements).toEqual([TASK])
    expect(collected.evidence.requirements).not.toContain(collected.evidence.task)
    expect(collected.evidence.resources).toEqual({ remainingSegments: 1, remainingDecisions: 2 })
  })

  it('uses only an acceptance command the parent itself declared', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Work intent: goal fix it; scope src/table.ts; acceptance node --test table.test.js',
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 0,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.acceptance).toMatchObject({
      command: 'node --test table.test.js',
      source: 'parent_declaration',
    })
    expect(collected.evidence.unknowns).not.toContain('no public check command was declared for this work')
  })

  it('reports unknowns from repeated errors, failing tests, and a missing check', async () => {
    const session = await newSession()
    const collected = collectExecutionEvidence({
      session,
      signals: signalsFor({
        lastAssistant: 'Fix the parser.',
        repeatedErrors: 2,
        lastError: { tool: 'edit', code: 'ENOENT' },
        lastTestOutcome: {
          tool: 'bash',
          ok: false,
          commandClass: 'test',
          tests: { passed: 1, failed: 3 },
        },
      }),
      pending: evidenceFor().pending,
      observationBytes: 512,
      remainingSegments: 0,
      remainingDecisions: 1,
      identities: [],
    })
    if (collected.kind !== 'ready') throw new Error('expected evidence')
    expect(collected.evidence.unknowns).toEqual([
      'repeated edit error ENOENT (2 times)',
      'failing tests reported: 3',
      'no public check command was declared for this work',
    ])
  })
})

describe('pending work', () => {
  it('reads the declared path and resolves it against the workspace', () => {
    expect(pendingPaths('D:/ws', 'edit', { path: 'src/a.ts', old_string: 'a' })).toEqual(['src/a.ts'])
    expect(pendingPaths('D:/ws', 'write', { file_path: 'D:\\ws\\src\\b.ts' })).toEqual(['src/b.ts'])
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
  })

  it('reports a call with no path as unscoped and oversized arguments as too large', () => {
    expect(pendingWork(undefined, 'edit', { old_string: 'a' }, 4096)).toEqual({ kind: 'unscoped' })
    expect(pendingWork(undefined, 'write', { path: 'src/a.ts', content: 'x'.repeat(200) }, 32))
      .toEqual({ kind: 'too_large' })
  })

  it('renders the complete arguments as one line and digests them', () => {
    const built = pendingWork(undefined, 'edit', { path: 'src/a.ts', old_string: 'a\n b', new_string: 'c' }, 4096)
    if (built.kind !== 'ready') throw new Error('expected pending work')
    expect(built.pending.summary).toBe(JSON.stringify({ path: 'src/a.ts', old_string: 'a\n b', new_string: 'c' }))
    expect(built.pending.paths).toEqual(['src/a.ts'])
    expect(built.pending.argumentsDigest).toMatch(/^[0-9a-f]{64}$/u)
  })
})

describe('cheap executor package', () => {
  it('states the pending operation, the scope, the facts, and its stop condition', () => {
    const built = executionPackage(evidenceFor())
    expect(built.scopePrefixes).toEqual(['src/table.ts'])
    expect(built.request.scope).toBe('src/table.ts')
    expect(built.request.goal).toContain('pending edit operation')
    expect(built.request.goal).toContain('not executed yet')
    expect(built.request.direction).toContain('old_string')
    expect(built.request.facts).toContain('read src/table.ts')
    expect(built.request.facts).toContain('unknown:')
    expect(built.request.acceptance).toBe('')
    expect(built.request.stopIf).not.toBe('')
  })

  it('states that no prior evidence exists when the fact list is empty', () => {
    const built = executionPackage(evidenceFor({ observations: [], dependencies: [], unknowns: [] }))
    expect(built.request.facts).toBe('No prior tool evidence is available; inspect the allowed paths first.')
  })

  it('does not anonymize the executor package the child receives', () => {
    const built = executionPackage(evidenceFor({
      objective: 'Reuse what base-model built.',
      observations: [{ source: 'read src/table.ts', fact: 'base-model note' }],
    }))
    expect(built.request.goal).toContain('base-model')
    expect(built.request.facts).toContain('base-model note')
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

  it('requires the observation budget that bounds the submitted facts', () => {
    const { maxToolSummaryBytes: _noSummary, ...withoutSummary } = baseConfig()
    expect(() => resolveConfig(withoutSummary))
      .toThrow(/maxToolSummaryBytes is required/u)
  })

  it('fills the documented label defaults and keeps the audit path', () => {
    const resolved = resolveConfig(baseConfig({ mode: 'apply', maxDecisionsPerTask: 3, auditPath: ' audit.jsonl ' }))
    expect(resolved.execution).toMatchObject({
      mode: 'apply',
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
