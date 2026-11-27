/**
 * Deterministic site capture: host-observed tool state, the complete site
 * patch, and the bounded pack a replacement session receives.
 */

import { describe, expect, it } from 'vitest'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { resolveConfig } from '../src/config.ts'
import {
  buildSitePatch,
  describeFile,
  observeAttempt,
  recoveryState,
  renderRecoveryPack,
  siteIsSafe,
  type ChainBudget,
  type SiteFacts,
} from '../src/recovery.ts'

function call(callId: string, name: string, args = '{}'): SessionEvent {
  return {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: brandString<ToolCallId>(callId), name, arguments: args },
  } as unknown as SessionEvent
}

function result(callId: string, isError = false, text = 'ok', code?: string): SessionEvent {
  return {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>(callId),
        content: [{ type: 'text', text }],
        isError,
      }),
      ...isError && code !== undefined ? { error: { name: 'ToolError', code } } : {},
    },
  } as unknown as SessionEvent
}

function assistant(text: string, inputTokens: number, outputTokens: number, cacheReadTokens?: number): SessionEvent {
  return {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'p', model: 'm' } }),
      stream: [],
      usage: { inputTokens, outputTokens, ...cacheReadTokens === undefined ? {} : { cacheReadTokens } },
    },
  } as unknown as SessionEvent
}

/** One request that settled without a message; usage only when the provider reported it. */
function failedAttempt(totalTokens?: number): SessionEvent {
  return {
    type: 'assistant/attempt',
    data: {
      turn: 1,
      step: 2,
      stream: totalTokens === undefined
        ? []
        : [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: totalTokens - 1, outputTokens: 1, totalTokens } } }],
    },
  } as unknown as SessionEvent
}

const budget: ChainBudget = {
  attempt: 1,
  maxAttempts: 2,
  spentTokens: 400,
  totalTokenBudget: 1_000,
  spentMs: 12_000,
  totalTimeoutMs: 60_000,
  requests: 5,
  responses: 5,
  failedRequests: 0,
  failedUsageUnknown: false,
}

function siteFacts(overrides: Partial<SiteFacts> = {}): SiteFacts {
  return {
    logicalTaskId: 'lt-1',
    attemptId: 'at-1',
    attempt: 1,
    childId: 'child-1',
    termination: 'malformed_response',
    stopReason: 'MALFORMED_RESPONSE',
    tools: [{ name: 'write', status: 'ok', path: 'src/parser.ts' }],
    unpaired: [],
    backgroundJobs: 0,
    usage: {
      requests: 5, responses: 5, failedRequests: 0,
      inputTokens: 380, outputTokens: 20, cacheReadTokens: 0, totalTokens: 400,
      failedUsageUnknown: false,
    },
    files: [{ path: 'src/parser.ts', status: 'modified', added: 3, removed: 1 }],
    patch: '',
    patchSha256: 'a'.repeat(64),
    acceptance: { command: 'node check.mjs', attempted: true, passed: false, output: '2 failed' },
    verified: [],
    unverified: ['src/parser.ts'],
    remaining: ['Work intent: goal fix the parser; acceptance node check.mjs'],
    finalText: 'I will fix the parser next.',
    ...overrides,
  }
}

describe('attempt observation', () => {
  it('pairs calls with results and sums the accounting one attempt reported', () => {
    const observation = observeAttempt([
      call('c1', 'read', '{"path":"src/a.ts"}'),
      result('c1'),
      call('c2', 'write', '{"path":"src/b.ts"}'),
      result('c2', true, 'bad args', 'INVALID_ARGS'),
      assistant('first', 100, 10),
      assistant('last', 200, 20, 5),
    ])
    expect(observation.available).toBe(true)
    expect(observation.tools).toEqual([
      { name: 'read', status: 'ok', path: 'src/a.ts' },
      { name: 'write', status: 'error', code: 'INVALID_ARGS', path: 'src/b.ts' },
    ])
    expect(observation.unpaired).toEqual([])
    expect(observation.usage).toEqual({
      requests: 2, responses: 2, failedRequests: 0,
      inputTokens: 300, outputTokens: 30, cacheReadTokens: 5, totalTokens: 330,
      failedUsageUnknown: false,
    })
    expect(observation.finalText).toBe('last')
  })

  it('marks a call that never reported a result as unknown and bounds the final text', () => {
    const observation = observeAttempt([
      call('c1', 'write', '{"path":"src/b.ts"}'),
      assistant('x'.repeat(2_000), 10, 1),
    ])
    expect(observation.tools).toEqual([{ name: 'write', status: 'unknown', path: 'src/b.ts' }])
    expect(observation.unpaired).toEqual(['write'])
    expect(observation.finalText).toHaveLength(600)
  })

  it('reports an unobservable child rather than assuming no tool ran', () => {
    const observation = observeAttempt(undefined)
    expect(observation.available).toBe(false)
    expect(observation.tools).toEqual([])
  })

  it('counts a request that settled without a message and keeps its usage separate', () => {
    const observation = observeAttempt([
      assistant('ok', 100, 10),
      failedAttempt(4_000),
    ])
    expect(observation.usage).toEqual({
      requests: 2, responses: 1, failedRequests: 1,
      inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, totalTokens: 110,
      failedTokens: 4_000, failedUsageUnknown: false,
    })
  })

  it('leaves a failed request usage unknown rather than zero when none was reported', () => {
    const observation = observeAttempt([assistant('ok', 100, 10), failedAttempt()])
    expect(observation.usage.requests).toBe(2)
    expect(observation.usage.failedRequests).toBe(1)
    expect(observation.usage.failedTokens).toBeUndefined()
    expect(observation.usage.failedUsageUnknown).toBe(true)
  })

  it('counts a shell result that started a background job', () => {
    const observation = observeAttempt([
      call('c1', 'pwsh', '{"command":"node check.mjs"}'),
      result('c1', false, 'started background job pwsh-12'),
    ])
    expect(observation.backgroundJobs).toBe(1)
  })
})

describe('site safety', () => {
  it('refuses a site whose mutating call has no recorded result', () => {
    const observation = observeAttempt([call('c1', 'apply_patch', '{}')])
    expect(siteIsSafe(observation)).toEqual({ safe: false, reason: 'unconfirmed_tool_call:apply_patch' })
  })

  it('accepts an unpaired read-only call, which cannot have changed the site', () => {
    const observation = observeAttempt([call('c1', 'grep', '{}'), call('c2', 'read', '{}')])
    expect(siteIsSafe(observation)).toEqual({ safe: true })
  })

  it('refuses a site whose shell left a background job unconfirmed', () => {
    const observation = observeAttempt([call('c1', 'pwsh', '{}'), result('c1', false, 'started background job job-1')])
    expect(siteIsSafe(observation)).toEqual({ safe: false, reason: 'background_job_unconfirmed' })
  })

  it('refuses to continue when no child events were observable', () => {
    expect(siteIsSafe(observeAttempt(undefined))).toEqual({ safe: false, reason: 'child_events_unavailable' })
  })
})

describe('site patch', () => {
  it('describes added, modified, and deleted files with line counts', () => {
    expect(describeFile('a.ts', undefined, 'one\ntwo\n')).toEqual({ path: 'a.ts', status: 'added', added: 2, removed: 0 })
    expect(describeFile('b.ts', 'keep\ndrop\n', 'keep\nnew\n')).toEqual({ path: 'b.ts', status: 'modified', added: 1, removed: 1 })
    expect(describeFile('c.ts', 'gone\n', undefined)).toEqual({ path: 'c.ts', status: 'deleted', added: 0, removed: 1 })
  })

  it('exports one complete patch with new and deleted files and a stable digest', () => {
    const changes = [
      { path: 'b.ts', before: 'keep\ndrop\n', after: 'keep\nnew\n' },
      { path: 'a.ts', before: undefined, after: 'one\n' },
      { path: 'c.ts', before: 'gone\n', after: undefined },
    ]
    const first = buildSitePatch(changes)
    const second = buildSitePatch([...changes].reverse())
    expect(first.patch).toBe(second.patch)
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(first.patch).toContain('--- a/a.ts')
    expect(first.patch).toContain('+one')
    expect(first.patch).toContain('--- a/b.ts')
    expect(first.patch).toContain('-drop')
    expect(first.patch).toContain('+new')
    expect(first.patch).toContain('--- a/c.ts')
    expect(first.patch).toContain('-gone')
    // Hunks start at the surrounding context, not at line 1 of a later file.
    expect(first.patch.split('\n').filter(line => line.startsWith('@@'))).toHaveLength(3)
  })

  it('names each hunk own line numbers after an earlier insertion', () => {
    const before = `${Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n')}\n`
    const after = `inserted\n${before}`.replace('line 15\n', 'line 15 changed\n')
    const patch = buildSitePatch([{ path: 'd.ts', before, after }]).patch
    const headers = patch.split('\n').filter(line => line.startsWith('@@'))
    expect(headers).toHaveLength(2)
    // The top insertion starts both sides at line 1; the later edit sits one
    // line further in the new file than in the old one.
    expect(headers[0]).toMatch(/^@@ -1,3 \+1,4 @@/)
    expect(headers[1]).toMatch(/^@@ -12,7 \+13,7 @@/)
  })

  it('emits nothing for an unchanged file', () => {
    expect(buildSitePatch([{ path: 'same.ts', before: 'x\n', after: 'x\n' }]).patch).toBe('')
  })
})

describe('recovery pack', () => {
  it('separates host observation, check result, and the previous statement', () => {
    const pack = renderRecoveryPack(siteFacts(), budget)
    expect(pack).toContain('logical task: lt-1')
    expect(pack).toContain('attempt: 1 of 2 (at-1)')
    expect(pack).toContain('previous session: child-1')
    expect(pack).toContain('termination: malformed_response')
    expect(pack).toContain('sha256 ' + 'a'.repeat(64))
    expect(pack).toContain('- src/parser.ts (modified, +3 -1)')
    expect(pack).toContain('- write ok src/parser.ts')
    expect(pack).toContain('[check result] acceptance `node check.mjs` → failed')
    expect(pack).toContain('2 failed')
    expect(pack).toContain('verified: none')
    expect(pack).toContain('remaining goal')
    expect(pack).toContain('[previous model statement — unverified, truncated]')
    expect(pack).toContain('- remaining: 1 attempt(s); 600 of 1000 tokens; 48s')
    expect(pack).toContain('already spent: 400 tokens over 5 request(s) (5 responses, 0 failed request(s)), 12s')
    expect(pack).toContain('Read the actual files')
  })

  it('states the one-call size rule only when a limit is configured', () => {
    const limited = renderRecoveryPack(siteFacts(), budget, { editLimit: 2_000 })
    expect(limited).toContain('at most 2000 characters')
    expect(renderRecoveryPack(siteFacts(), budget)).not.toContain('at most 2000 characters')
  })

  it('says so when a failed request reported no usage instead of counting it as zero', () => {
    const spent = { ...budget, requests: 3, responses: 2, failedRequests: 1, failedUsageUnknown: true }
    const pack = renderRecoveryPack(siteFacts(), spent)
    expect(pack).toContain('1 failed request(s), usage partly unknown')
    expect(pack).not.toContain('0 failed request(s)')
  })

  it('says so when the attempt changed no file', () => {
    const pack = renderRecoveryPack(siteFacts({ files: [], tools: [] }), budget)
    expect(pack).toContain('none — the attempt changed no file')
    expect(pack).toContain('no tool call was observed')
  })

  it('never carries tool arguments, so no side effect can be replayed', () => {
    const observation = observeAttempt([
      call('c1', 'pwsh', '{"command":"rm -rf /important"}'),
      result('c1', false, 'ok'),
    ])
    const pack = renderRecoveryPack(siteFacts({ tools: observation.tools, unpaired: observation.unpaired }), budget)
    expect(pack).toContain('- pwsh ok')
    expect(pack).not.toContain('rm -rf')
    expect(JSON.stringify(recoveryState(siteFacts(), budget))).not.toContain('rm -rf')
  })

  it('names the unpaired calls and the unconfirmed background job', () => {
    const pack = renderRecoveryPack(siteFacts({ unpaired: ['write'], backgroundJobs: 2 }), budget)
    expect(pack).toContain('calls that never reported a result: write')
    expect(pack).toContain('2 shell result(s) reported a background job')
  })
})

describe('recovery state', () => {
  it('carries facts only and bounds the previous statement', () => {
    const state = recoveryState(siteFacts({ finalText: 'y'.repeat(900) }), budget)
    expect(state['logicalTask']).toEqual({ id: 'lt-1', attempt: 1, maxAttempts: 2, previousSession: 'child-1' })
    expect(state['budget']).toEqual({
      spentTokens: 400, totalTokenBudget: 1_000, spentMs: 12_000, totalTimeoutMs: 60_000,
      requests: 5, responses: 5, failedRequests: 0, attemptsLeft: 1,
    })
    expect((state['previousAttemptStatement'] as string).length).toBe(300)
    const site = state['site'] as Record<string, unknown>
    expect(site['changedFiles']).toEqual([{ path: 'src/parser.ts', status: 'modified', added: 3, removed: 1 }])
    expect(site['acceptance']).toEqual({
      command: 'node check.mjs', state: 'failed', attempted: true, passed: false, output: '2 failed',
    })
  })

  it('keeps an unexecuted check out of the checked evidence', () => {
    const site = siteFacts({ acceptance: { command: 'node check.mjs', attempted: false, passed: false, output: 'malformed response' } })
    const state = recoveryState(site, budget) as { readonly site: Record<string, unknown> }
    expect(state.site['acceptance']).toEqual({
      command: 'node check.mjs', state: 'not_executed', attempted: false, passed: false, output: '',
    })
    const pack = renderRecoveryPack(site, budget)
    expect(pack).toContain('→ not executed')
    expect(pack).not.toContain('→ failed')
    expect(pack).not.toContain('malformed response')
  })

  it('reports an uncapped budget as such', () => {
    const state = recoveryState(siteFacts(), { ...budget, totalTokenBudget: undefined }) as {
      readonly budget: Record<string, unknown>
    }
    expect(state.budget['totalTokenBudget']).toBe('uncapped')
  })
})


describe('recovery policy', () => {
  const base = {
    delegation: {
      mode: 'apply' as const,
      provider: 'spawn',
      timeoutMs: 60_000,
      acceptanceTimeoutMs: 10_000,
      candidates: [{ id: 'flash', provider: 'mock', model: 'flash-model' }],
      auditPath: 'D:/tmp/delegation-audit.jsonl',
    },
  }

  it('keeps the single-attempt policy when the block is absent', () => {
    const resolved = resolveConfig(base)
    expect(resolved.delegation?.recovery).toEqual({
      enabled: false, maxAttempts: 1, totalTokenBudget: undefined, totalTimeoutMs: 60_000, artifactDir: undefined,
    })
  })

  it('applies defaults and derives the artifact directory from the audit file', () => {
    const resolved = resolveConfig({
      ...base,
      delegation: { ...base.delegation, recovery: { enabled: true } },
    })
    expect(resolved.delegation?.recovery).toEqual({
      enabled: true, maxAttempts: 2, totalTokenBudget: undefined, totalTimeoutMs: 120_000,
      artifactDir: 'D:/tmp',
    })
  })

  it('rejects a recovery policy that cannot recover', () => {
    expect(() => resolveConfig({
      ...base,
      delegation: { ...base.delegation, recovery: { enabled: true, maxAttempts: 1 } },
    })).toThrow(/maxAttempts must be at least 2/)
    expect(() => resolveConfig({
      ...base,
      delegation: { ...base.delegation, recovery: { enabled: true, totalTokenBudget: 0 } },
    })).toThrow(/totalTokenBudget must be a positive integer/)
  })

  it('resolves a positive edit limit and rejects a zero one', () => {
    const resolved = resolveConfig({
      ...base,
      delegation: { ...base.delegation, editLimit: 2_000 },
    })
    expect(resolved.delegation?.editLimit).toBe(2_000)
    expect(resolveConfig(base).delegation?.editLimit).toBeUndefined()
    expect(() => resolveConfig({
      ...base,
      delegation: { ...base.delegation, editLimit: 0 },
    })).toThrow(/editLimit must be a positive safe integer/)
  })

  it('leaves recovery disabled when the block is explicitly off', () => {
    const resolved = resolveConfig({
      ...base,
      delegation: { ...base.delegation, recovery: { enabled: false, maxAttempts: 3 } },
    })
    expect(resolved.delegation?.recovery.enabled).toBe(false)
    expect(resolved.delegation?.recovery.maxAttempts).toBe(1)
  })
})
