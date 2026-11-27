/**
 * Keyless tests of the evidence-based candidate generator: what it may cite,
 * when it is ripe, how it de-duplicates, and how a candidate expires.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  buildCandidate,
  CandidateTracker,
  clusterFor,
  deriveTrigger,
  renderProposal,
  searchHitPaths,
  sourceGraph,
  type CandidateBasis,
  type CandidateDerivation,
} from '../src/candidate.ts'
import type { ResolvedCandidateConfig } from '../src/config.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** A workspace whose fetch files import one shared utility, like the task's. */
function fetchWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'decision-routing-candidate-'))
  roots.push(root)
  mkdirSync(join(root, 'src', 'fetch', 'utilities'), { recursive: true })
  writeFileSync(join(root, 'src', 'fetch', 'Request.ts'), "import FetchBodyUtility from './utilities/FetchBodyUtility.js'\n")
  writeFileSync(join(root, 'src', 'fetch', 'Response.ts'), "import FetchBodyUtility from './utilities/FetchBodyUtility.js'\n")
  writeFileSync(join(root, 'src', 'fetch', 'utilities', 'FetchBodyUtility.ts'), 'export default class FetchBodyUtility {}\n')
  return root
}

function readFact(step: number, path: string): CandidateBasis {
  return { kind: 'read', turn: 1, step, toolCallId: `call-${step}-${path}`, path }
}

function checkFact(step: number, command: string, passed: number, failed: number): CandidateBasis {
  return { kind: 'check', turn: 1, step, toolCallId: `call-${step}-check`, command, passed, failed }
}

const CHECK = 'node segment-check.mjs --probe=request-abort'
const SCOPE = ['src/fetch/Request.ts', 'src/fetch/Response.ts', 'src/fetch/utilities/FetchBodyUtility.ts']

interface DeriveOptions {
  readonly step?: number
  readonly mutations?: readonly { turn: number; step: number; path?: string }[]
  readonly changedFiles?: readonly string[]
  readonly requireFailingCheck?: boolean
  readonly root?: string
}

/** Run the same three steps the tracker runs: trigger, cluster, build. */
function derive(facts: readonly CandidateBasis[], options: DeriveOptions = {}): CandidateDerivation {
  const input = {
    turn: 1,
    step: options.step ?? 1,
    facts,
    mutations: options.mutations ?? [],
    changedFiles: options.changedFiles ?? [],
    windowSteps: 6,
    minFiles: 2,
    requireFailingCheck: options.requireFailingCheck ?? true,
  }
  const trigger = deriveTrigger(input)
  if (trigger.kind === 'suppressed') return trigger
  const cluster = clusterFor({
    cwd: options.root ?? fetchWorkspace(),
    facts,
    located: trigger.located,
    minFiles: input.minFiles,
    changed: path => input.changedFiles.includes(path) || input.mutations.some(fact => fact.path === path),
  })
  if ('reason' in cluster) return { kind: 'suppressed', reason: cluster.reason }
  return buildCandidate({
    ...input, acceptance: trigger.acceptance, invariants: trigger.invariants, located: trigger.located, cluster,
  })
}

interface Harness {
  readonly tracker: CandidateTracker
  readonly session: Session
  readonly appended: { readonly type: string; readonly data: { readonly message?: { readonly content: readonly unknown[] } } }[]
  readonly emit: (event: unknown) => void
  readonly setChanged: (paths: string[]) => void
}

function harness(cwd: string, overrides: Partial<ResolvedCandidateConfig> = {}): Harness {
  const listeners: ((session: Session, event: SessionEvent) => void)[] = []
  const ctx = {
    on: (name: string, handler: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.push(handler)
      return () => {}
    },
  } as unknown as Context
  const appended: Harness['appended'] = []
  const session = {
    header: { cwd, origin: undefined },
    append: (type: string, data: unknown) => { appended.push({ type, data: data as Harness['appended'][number]['data'] }) },
  } as unknown as Session
  let changed: string[] = []
  const tracker = new CandidateTracker(ctx, {
    enabled: true, windowSteps: 6, minFiles: 2, maxProposals: 3, requireFailingCheck: true, auditPath: undefined,
    ...overrides,
  }, () => changed)
  return {
    tracker,
    session,
    appended,
    emit: (event: unknown) => { for (const listener of listeners) listener(session, event as SessionEvent) },
    setChanged: (paths: string[]) => { changed = paths },
  }
}

/** One scripted tool call event. */
function callEvent(step: number, callId: string, name: string, args: Record<string, unknown>): unknown {
  return { type: 'tool/call', data: { turn: 1, step, callId: brandString<ToolCallId>(callId), name, arguments: JSON.stringify(args) } }
}

/** One scripted tool result event. */
function resultEvent(step: number, callId: string, text: string, isError = false): unknown {
  return {
    type: 'tool/result',
    data: {
      turn: 1, step,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>(callId),
        content: [{ type: 'text', text }],
        ...isError ? { isError: true } : {},
      }),
    },
    surfaceOp: 'append',
  }
}

/** Run one investigation batch: the three fetch files and a failing check. */
function investigation(h: Harness, step: number): void {
  for (const [index, path] of SCOPE.entries()) {
    h.emit(callEvent(step, `read-${index}-${step}`, 'read', { file_path: path }))
    h.emit(resultEvent(step, `read-${index}-${step}`, 'contents'))
  }
  h.emit(callEvent(step, `check-${step}`, 'pwsh', { command: CHECK }))
  h.emit(resultEvent(step, `check-${step}`, 'Tests  1 failed | 99 passed (100)', true))
}

describe('candidate derivation from observed evidence', () => {
  it('proposes the verified component with the failing check as acceptance', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(2, 'src/fetch/Response.ts'), readFact(2, 'src/fetch/utilities/FetchBodyUtility.ts'), checkFact(2, CHECK, 0, 1)]
    const derivation = derive(facts, { step: 2 })
    expect(derivation.kind).toBe('proposed')
    if (derivation.kind !== 'proposed') return
    expect([...derivation.scope].sort()).toEqual([...SCOPE].sort())
    expect(derivation.relations.length).toBeGreaterThanOrEqual(2)
    expect(derivation.acceptance.command).toBe(CHECK)
  })

  it('never cites evidence that had not happened when the candidate was proposed', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(2, 'src/fetch/Response.ts'), checkFact(2, CHECK, 0, 1), readFact(9, 'src/fetch/utilities/FetchBodyUtility.ts')]
    const derivation = derive(facts, { step: 2 })
    expect(derivation.kind).toBe('proposed')
    if (derivation.kind !== 'proposed') return
    expect(JSON.stringify(derivation.basis)).not.toContain('FetchBodyUtility')
    expect(derivation.scope).not.toContain('src/fetch/utilities/FetchBodyUtility.ts')
  })

  it('does not turn a co-occurring search hit into a known dependency', () => {
    const facts = [
      readFact(1, 'src/fetch/Request.ts'),
      readFact(1, 'src/fetch/Response.ts'),
      { kind: 'search' as const, turn: 1, step: 1, toolCallId: 'grep-1', path: 'src/window/DetachedWindowAPI.ts', pattern: 'AbortError' },
      checkFact(1, CHECK, 0, 1),
    ]
    const derivation = derive(facts)
    expect(derivation.kind).toBe('proposed')
    if (derivation.kind !== 'proposed') return
    expect(derivation.scope).toEqual(['src/fetch/Request.ts', 'src/fetch/Response.ts'])
    expect(derivation.unknownDependencies.join(' ')).toContain('DetachedWindowAPI.ts')
    expect(derivation.unknownDependencies.join(' ')).toContain('未读取')
  })

  it('refuses to propose a component the batch has already edited', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(1, 'src/fetch/Response.ts'), checkFact(1, CHECK, 0, 1)]
    const derivation = derive(facts, { mutations: [{ turn: 1, step: 1, path: 'src/fetch/Request.ts' }] })
    expect(derivation).toEqual({ kind: 'suppressed', reason: 'scope_already_changed' })
  })

  it('does not treat an unrelated edit as implementation of the candidate', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(1, 'src/fetch/Response.ts'), checkFact(1, CHECK, 0, 1)]
    const derivation = derive(facts, {
      mutations: [{ turn: 1, step: 1, path: 'test/zz-tmp-probe.test.ts' }],
      changedFiles: ['test/zz-tmp-probe.test.ts'],
    })
    expect(derivation.kind).toBe('proposed')
  })

  it('requires an observed failing check by default and uses the latest passing one when relaxed', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(1, 'src/fetch/Response.ts'), checkFact(1, CHECK, 99, 0)]
    expect(derive(facts)).toEqual({ kind: 'suppressed', reason: 'no_failing_check' })
    expect(derive(facts, { requireFailingCheck: false }).kind).toBe('proposed')
  })

  it('treats a non-zero check command without parsed counts as the acceptance entry', () => {
    const facts: CandidateBasis[] = [
      readFact(1, 'src/fetch/Request.ts'),
      readFact(1, 'src/fetch/Response.ts'),
      { kind: 'check', turn: 1, step: 1, toolCallId: 'check-1', command: CHECK, ok: false },
    ]
    const derivation = derive(facts)
    expect(derivation.kind).toBe('proposed')
    if (derivation.kind !== 'proposed') return
    expect(derivation.acceptance.command).toBe(CHECK)
  })

  it('does not label a scope file as unread when it was read before the recent window', () => {
    const facts = [readFact(1, 'src/fetch/Request.ts'), readFact(1, 'src/fetch/Response.ts'), checkFact(9, CHECK, 0, 1)]
    const derivation = derive(facts, { step: 9 })
    expect(derivation.kind).toBe('proposed')
    if (derivation.kind !== 'proposed') return
    expect(derivation.unknownDependencies.join(' ')).not.toContain('Request.ts')
    expect(derivation.unknownDependencies.join(' ')).not.toContain('Response.ts')
  })

  it('keeps a search-only file out of the scope', () => {
    const facts = [
      readFact(1, 'src/fetch/Request.ts'),
      { kind: 'search' as const, turn: 1, step: 1, toolCallId: 'grep-1', path: 'src/fetch/Response.ts', pattern: 'AbortError' },
      checkFact(1, CHECK, 0, 1),
    ]
    expect(derive(facts)).toEqual({ kind: 'suppressed', reason: 'no_related_cluster' })
  })

  it('needs more than one located file', () => {
    expect(derive([readFact(1, 'src/fetch/Request.ts'), checkFact(1, CHECK, 0, 1)]))
      .toEqual({ kind: 'suppressed', reason: 'evidence_too_thin' })
  })

  it('needs a verified relation between the located files', () => {
    const root = mkdtempSync(join(tmpdir(), 'decision-routing-unrelated-'))
    roots.push(root)
    mkdirSync(join(root, 'src', 'a'), { recursive: true })
    mkdirSync(join(root, 'src', 'b'), { recursive: true })
    writeFileSync(join(root, 'src', 'a', 'One.ts'), 'export const one = 1\n')
    writeFileSync(join(root, 'src', 'b', 'Two.ts'), 'export const two = 2\n')
    const derivation = derive([readFact(1, 'src/a/One.ts'), readFact(1, 'src/b/Two.ts'), checkFact(1, CHECK, 0, 1)], { root })
    expect(derivation).toEqual({ kind: 'suppressed', reason: 'no_related_cluster' })
  })
})

describe('candidate lifecycle at step boundaries', () => {
  it('delivers one proposal into the next step and never re-proposes unchanged evidence', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    expect(h.appended).toHaveLength(1)
    const text = JSON.stringify(h.appended[0])
    expect(text).toContain('HOST CANDIDATE seg-1')
    expect(text).toContain('src/fetch/Request.ts')
    expect(text).toContain(CHECK)
    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('proposed')

    h.emit({ type: 'step/start', data: { turn: 1, step: 3 } })
    investigation(h, 3)
    h.emit({ type: 'step/end', data: { turn: 1, step: 3 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 4 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(1)
    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('proposed')
  })

  it('expires a proposal when its scope file changes', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    h.emit(callEvent(2, 'edit-1', 'edit', { path: 'src/fetch/Request.ts', old_string: 'a', new_string: 'b' }))
    h.emit(resultEvent(2, 'edit-1', 'ok'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 2 } })

    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('expired')
    expect(h.tracker.resolve(h.session, 'seg-1')?.reason).toBe('scope_changed')
  })

  it('expires a proposal when the turn ends and when its check starts passing', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    h.emit(callEvent(2, 'check-2', 'pwsh', { command: CHECK }))
    h.emit(resultEvent(2, 'check-2', '99 passing'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 2 } })
    expect(h.tracker.resolve(h.session, 'seg-1')?.reason).toBe('acceptance_now_passes')

    h.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('expired')
  })

  it('counts a failing check whose tool result is an error as evidence', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(1)
    expect(JSON.stringify(h.appended[0])).toContain(CHECK)
  })

  it('does not treat a failed edit as a change to the candidate scope', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    h.emit(callEvent(2, 'edit-fail', 'edit', { path: 'src/fetch/Request.ts', old_string: 'a', new_string: 'b' }))
    h.emit(resultEvent(2, 'edit-fail', 'stale file', true))
    h.emit({ type: 'step/end', data: { turn: 1, step: 2 } })
    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('proposed')
  })

  it('expires a proposal when an apply_patch touches its scope', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    h.emit(callEvent(2, 'patch-1', 'apply_patch', {
      input: '*** Begin Patch\n*** Update File: src/fetch/Request.ts\n@@\n-a\n+b\n*** End Patch',
    }))
    h.emit(resultEvent(2, 'patch-1', 'applied'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 2 } })
    expect(h.tracker.resolve(h.session, 'seg-1')?.reason).toBe('scope_changed')
  })

  it('reads a background check through its job output before proposing', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    for (const [index, path] of SCOPE.entries()) {
      h.emit(callEvent(1, `read-${index}`, 'read', { file_path: path }))
      h.emit(resultEvent(1, `read-${index}`, 'contents'))
    }
    h.emit(callEvent(1, 'check-1', 'pwsh', { command: CHECK }))
    h.emit(resultEvent(1, 'check-1', 'started background job pwsh-abc'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(0)

    h.emit(callEvent(2, 'job-1', 'job_output', { job_id: 'pwsh-abc', wait: true }))
    h.emit(resultEvent(2, 'job-1', 'Tests  4 failed | 99 passed (103)\n[status: completed, exit code: 1]'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 2 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 3 } })
    await Promise.resolve()

    expect(h.appended).toHaveLength(1)
    const text = JSON.stringify(h.appended[0])
    expect(text).toContain(CHECK)
    expect(text).toContain('4 失败')
  })

  it('ignores a job output that is still running', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    for (const [index, path] of SCOPE.entries()) {
      h.emit(callEvent(1, `read-${index}`, 'read', { file_path: path }))
      h.emit(resultEvent(1, `read-${index}`, 'contents'))
    }
    h.emit(callEvent(1, 'check-1', 'pwsh', { command: CHECK }))
    h.emit(resultEvent(1, 'check-1', 'started background job pwsh-abc'))
    h.emit(callEvent(1, 'job-1', 'job_output', { job_id: 'pwsh-abc' }))
    h.emit(resultEvent(1, 'job-1', 'still running'))
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(0)
  })

  it('lets the parent confirm once and rejects the same candidate afterwards', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    expect(h.tracker.confirm(h.session, 'seg-1', 'make the read reject with AbortError')?.status).toBe('confirmed')
    expect(h.tracker.confirm(h.session, 'seg-1', 'again')).toBeUndefined()
    expect(h.tracker.resolve(h.session, 'seg-1')?.parentGoal).toBe('make the read reject with AbortError')
  })

  it('records a parent rejection without any Decision path', async () => {
    const h = harness(fetchWorkspace())
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()

    expect(h.tracker.reject(h.session, 'seg-1', 'the abort path is in FetchBodyUtility')).toBe(true)
    expect(h.tracker.resolve(h.session, 'seg-1')?.status).toBe('rejected')
    expect(h.tracker.reject(h.session, 'seg-1', 'again')).toBe(false)
  })

  it('proposes nothing when generation is disabled', async () => {
    const h = harness(fetchWorkspace(), { enabled: false })
    h.emit({ type: 'turn/start', data: { turn: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 1 } })
    investigation(h, 1)
    h.emit({ type: 'step/end', data: { turn: 1, step: 1 } })
    h.emit({ type: 'step/start', data: { turn: 1, step: 2 } })
    await Promise.resolve()
    expect(h.appended).toHaveLength(0)
  })
})

describe('verified relations and rendering', () => {
  it('groups files that import each other or share an import under their common directory', () => {
    const root = fetchWorkspace()
    const graph = sourceGraph(root, SCOPE)
    expect(graph.relations).toEqual(expect.arrayContaining([
      { from: 'src/fetch/Request.ts', to: 'src/fetch/utilities/FetchBodyUtility.ts', kind: 'import' },
      { from: 'src/fetch/Response.ts', to: 'src/fetch/utilities/FetchBodyUtility.ts', kind: 'import' },
    ]))
    expect(graph.components).toHaveLength(1)
    expect([...graph.components[0]!].sort()).toEqual([...SCOPE].sort())
  })

  it('labels a relation through one shared generic import instead of calling it a direct import', () => {
    const root = mkdtempSync(join(tmpdir(), 'decision-routing-apart-'))
    roots.push(root)
    mkdirSync(join(root, 'src', 'fetch'), { recursive: true })
    mkdirSync(join(root, 'src', 'window'), { recursive: true })
    writeFileSync(join(root, 'src', 'PropertySymbol.ts'), 'export const symbols = {}\n')
    writeFileSync(join(root, 'src', 'fetch', 'Request.ts'), "import { symbols } from '../PropertySymbol.js'\n")
    writeFileSync(join(root, 'src', 'window', 'Window.ts'), "import { symbols } from '../PropertySymbol.js'\n")
    const graph = sourceGraph(root, ['src/fetch/Request.ts', 'src/window/Window.ts'])
    expect(graph.relations).toEqual([
      { from: 'src/fetch/Request.ts', to: 'src/window/Window.ts', kind: 'shared-import', via: 'src/PropertySymbol.ts' },
    ])
    // A shared module explains the pair but must not merge components through
    // every consumer of a generic utility.
    expect(graph.components).toHaveLength(2)
  })

  it('renders the evidence, the unknowns, and both answers without claiming approval', () => {
    const record = {
      id: 'seg-1', turn: 1, proposalStep: 4,
      scope: ['src/fetch/Request.ts', 'src/fetch/Response.ts'],
      basis: [
        { kind: 'read' as const, turn: 1, step: 2, toolCallId: 'c1', path: 'src/fetch/Request.ts' },
        { kind: 'check' as const, turn: 1, step: 4, toolCallId: 'c2', command: CHECK, passed: 0, failed: 1 },
      ],
      observedRelations: [], weakRelations: ['src/fetch/Response.ts'],
      unknownDependencies: ['src/window/DetachedWindowAPI.ts：同窗口搜索命中但未读取，可能是被遗漏的依赖'],
      invariants: ['`node public-check.mjs` 在 step 3 通过（99 项通过）'],
      acceptance: CHECK, acceptanceBasis: { kind: 'check' as const, turn: 1, step: 4, toolCallId: 'c2', command: CHECK },
      fingerprint: 'f', status: 'proposed' as const,
    }
    const text = renderProposal(record)
    expect(text).toContain('未确认')
    expect(text).toContain('仅有共现')
    expect(text).toContain('未知')
    expect(text).toContain(CHECK)
    expect(text).toContain('stale=true')
  })

  it('parses a grep result grouped by file', () => {
    const text = 'Found 2 matches\n\nsrc/a.ts:\nLine 3: AbortError\n\nsrc/b.ts:\nLine 9: AbortError\n'
    expect(searchHitPaths(text)).toEqual(['src/a.ts', 'src/b.ts'])
  })
})
