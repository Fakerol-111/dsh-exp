/**
 * Native client decoding, usage preservation, and request bounding.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AlibabaDecisionClient,
  boundedState,
  readChoiceAnswer,
  readNoulAnswer,
} from '../src/alibaba.ts'
import type { ResolvedDecisionRoute } from '../src/config.ts'
import {
  readFixture,
  startDecisionServer,
  type DecisionTestServer,
} from './fixtures/server.ts'

const KEY_ENV = 'DECISION_ROUTING_CLIENT_KEY'

let server: DecisionTestServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** Build a client over one local endpoint. */
function client(endpoint: string, timeoutMs = 500, auditPath?: string): AlibabaDecisionClient {
  const route: ResolvedDecisionRoute = {
    provider: 'alibaba',
    model: 'decision-model-preview',
    endpoint,
    apiKeyEnv: KEY_ENV,
    timeoutMs,
    ...auditPath === undefined ? {} : { auditPath },
  }
  return new AlibabaDecisionClient(route)
}

/** The native request this suite submits. */
const REQUEST = {
  model: 'decision-model-preview',
  state: { task: 'Fix a failing test.' },
  questions: {
    route: {
      type: 'choice' as const,
      instructions: 'Which route?',
      criteria: { current: 'Keep.', candidate_1: 'Switch.' },
    },
  },
}

describe('Alibaba decision client', () => {
  it('decodes the captured success response and keeps every unreported usage bucket absent', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    server = await startDecisionServer(async () => ({ status: 200, body: fixture.response }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result.kind).toBe('success')
    if (result.kind !== 'success') return
    expect(result.nativeModel).toBe('decision-model-preview')
    expect(result.requestId).toBe('911f4d18-74a5-9dc4-8473-f3e7099d2875')
    expect(result.usage).toEqual({ inputTokens: 182 })
    expect(result.serverLatencyMs).toBe(76.2)
    expect(readChoiceAnswer(result.answers['route'])).toMatchObject({
      ok: true,
      answer: { type: 'choice', choice: 'candidate_1' },
    })
  })

  it('records the exact state and native answers in the configured audit file', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    server = await startDecisionServer(async () => ({ status: 200, body: fixture.response }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const dir = mkdtempSync(join(tmpdir(), 'decision-audit-'))
    const auditPath = join(dir, 'decisions.jsonl')
    try {
      await client(server.url, 500, auditPath).decide(
        REQUEST,
        AbortSignal.timeout(1_000),
        new AbortController().signal,
        AbortSignal.timeout(1_000),
      )
      const [line] = readFileSync(auditPath, 'utf8').trim().split('\n')
      const record = JSON.parse(line!) as Record<string, unknown>
      expect(record['state']).toEqual(REQUEST.state)
      expect(record['stateHash']).toMatch(/^[0-9a-f]{64}$/)
      expect(record['questions']).toMatchObject({ route: { criteria: { current: 'Keep.', candidate_1: 'Switch.' } } })
      expect(record['outcome']).toBe('success')
      expect(record['answers']).toMatchObject({ route: { type: 'choice', choice: 'candidate_1' } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a completed decision when audit mapping throws', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    server = await startDecisionServer(async () => ({ status: 200, body: fixture.response }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const dir = mkdtempSync(join(tmpdir(), 'decision-audit-map-'))
    const auditPath = join(dir, 'decisions.jsonl')
    try {
      const result = await client(server.url, 500, auditPath).decide(
        REQUEST,
        AbortSignal.timeout(1_000),
        new AbortController().signal,
        AbortSignal.timeout(1_000),
        () => { throw new Error('mapping failed') },
      )
      expect(result.kind).toBe('success')
      const record = JSON.parse(readFileSync(auditPath, 'utf8').trim()) as Record<string, unknown>
      expect(record['outcome']).toBe('success')
      expect(record['mapped']).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps a 400 response to an api_error with the service code and request id', async () => {
    const fixture = await readFixture('alibaba-decision-invalid.json')
    server = await startDecisionServer(async () => ({ status: 400, body: fixture.response }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({
      kind: 'failure',
      reason: 'api_error',
      status: 400,
      code: 'InvalidParameter',
      requestId: 'c0c1bc15-5731-9c1c-aba6-6401b8d04612',
    })
  })

  it('maps an invalid key to an api_error', async () => {
    const fixture = await readFixture('alibaba-decision-invalid-key.json')
    server = await startDecisionServer(async () => ({ status: 401, body: fixture.response }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', status: 401, code: 'invalid_api_key' })
  })

  it('rejects a non-JSON success body as malformed', async () => {
    server = await startDecisionServer(async () => ({ status: 200, body: {}, raw: 'not json' }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'malformed_response' })
  })

  it('rejects a success body without answers as malformed', async () => {
    server = await startDecisionServer(async () => ({ status: 200, body: { model: 'decision-model-preview' } }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'malformed_response' })
  })

  it('reports a missing credential without sending a request', async () => {
    server = await startDecisionServer(async () => ({ status: 200, body: {} }))
    vi.stubEnv(KEY_ENV, '')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'missing_credential' })
    expect(server.requests).toHaveLength(0)
  })

  it('reports a non-JSON error body as an api_error without details', async () => {
    server = await startDecisionServer(async () => ({ status: 500, body: {}, raw: 'not json' }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', status: 500 })
    expect(result).not.toHaveProperty('code')
  })

  it('reports a non-object error body without details', async () => {
    server = await startDecisionServer(async () => ({ status: 502, body: [] }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', status: 502 })
    expect(result).not.toHaveProperty('code')
  })

  it('reports a transport failure as an api_error with its message', async () => {
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client('http://127.0.0.1:1/compatible-mode/v1/systemone').decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error' })
    expect(typeof (result as { message?: unknown }).message).toBe('string')
  })

  it('reports a non-Error transport rejection as its string form', async () => {
    vi.stubEnv(KEY_ENV, 'test-key')
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('network down')
    const result = await client('https://example.test').decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', message: 'network down' })
  })

  it('rethrows the caller abort reason', async () => {
    server = await startDecisionServer(async () => ({ status: 200, body: {}, delayMs: 200 }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(1_000)
    const pending = client(server.url).decide(
      REQUEST,
      AbortSignal.any([controller.signal, deadline]),
      controller.signal,
      deadline,
    )
    setTimeout(() => { controller.abort('caller stopped') }, 10)
    await expect(pending).rejects.toBe('caller stopped')
  })

  it('omits an absent error code', async () => {
    server = await startDecisionServer(async () => ({ status: 500, body: { message: 'boom' } }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', status: 500, message: 'boom' })
    expect(result).not.toHaveProperty('code')
  })

  it('omits an absent error message', async () => {
    server = await startDecisionServer(async () => ({ status: 503, body: { code: 'Busy' } }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const result = await client(server.url).decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'api_error', status: 503, code: 'Busy' })
    expect(result).not.toHaveProperty('message')
  })

  it('returns a timeout when the response body stalls past the deadline', async () => {
    server = await startDecisionServer(async () => ({
      status: 200,
      body: {},
      hangBody: '{"model":"decision-model-preview","answers":{',
    }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const deadline = AbortSignal.timeout(20)
    const result = await client(server.url).decide(
      REQUEST,
      deadline,
      new AbortController().signal,
      deadline,
    )
    expect(result).toMatchObject({ kind: 'failure', reason: 'timeout' })
  })

  it('rethrows the caller abort reason while the response body is arriving', async () => {
    server = await startDecisionServer(async () => ({ status: 200, body: {}, hangBody: '{"answers":{' }))
    vi.stubEnv(KEY_ENV, 'test-key')
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(1_000)
    const pending = client(server.url).decide(
      REQUEST,
      AbortSignal.any([controller.signal, deadline]),
      controller.signal,
      deadline,
    )
    setTimeout(() => { controller.abort('caller stopped') }, 20)
    await expect(pending).rejects.toBe('caller stopped')
  })

  it('reports a failed body read as an api_error with its status and message', async () => {
    vi.stubEnv(KEY_ENV, 'test-key')
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.reject(new Error('body broke')),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the non-Error body rejection is the scenario.
        text: () => Promise.reject('body broke'),
      } as Response)
    const first = await client('https://example.test').decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(first).toMatchObject({ kind: 'failure', reason: 'api_error', status: 200, message: 'body broke' })
    const second = await client('https://example.test').decide(
      REQUEST,
      AbortSignal.timeout(1_000),
      new AbortController().signal,
      AbortSignal.timeout(1_000),
    )
    expect(second).toMatchObject({ kind: 'failure', reason: 'api_error', status: 200, message: 'body broke' })
  })

  it('honors an already-aborted signal before reading the body', async () => {
    vi.stubEnv(KEY_ENV, 'test-key')
    const controller = new AbortController()
    controller.abort('caller stopped')
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.resolve('{}'),
    } as Response)
    await expect(client('https://example.test').decide(
      REQUEST,
      controller.signal,
      controller.signal,
      AbortSignal.timeout(1_000),
    )).rejects.toBe('caller stopped')
  })

  it('validates Choice and Noul answer fields', () => {
    expect(readChoiceAnswer({ type: 'choice', choice: 'current' })).toEqual({
      ok: false,
      reason: 'malformed_response',
    })
    expect(readChoiceAnswer({ type: 'noul', noul: 1 })).toEqual({ ok: false, reason: 'malformed_response' })
    expect(readNoulAnswer({ type: 'noul', noul: 0.4 })).toEqual({
      ok: true,
      answer: { type: 'noul', noul: 0.4 },
    })
    expect(readNoulAnswer({ type: 'noul', noul: 2 })).toEqual({ ok: false, reason: 'malformed_response' })
  })

  it('bounds the state by truncating only the task', () => {
    const fixed = { stage: 'task_start', baseline: { provider: 'p', model: 'm' } }
    const task = '任务'.repeat(200)
    const state = boundedState(fixed, task, 200)
    expect(state).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThanOrEqual(200)
    expect((state?.['task'] as string).length).toBeLessThan(task.length)
    expect(boundedState(fixed, task, 10)).toBeUndefined()
  })
})
