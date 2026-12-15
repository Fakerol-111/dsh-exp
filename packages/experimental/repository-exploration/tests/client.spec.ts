/** Native multi-question response validation and credential-free audit behavior. */

import { afterEach, expect, it, vi } from 'vitest'
import { createDecisionClient } from '../src/client.ts'
import type { Question } from '../src/types.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
const question: Question = { type: 'choice', name: 'read_0', instructions: 'Read this file?',
  choices: [{ value: 'yes', description: 'Read.' }, { value: 'no', description: 'Defer.' }] }
const answer = { type: 'choice', name: 'read_0', choice: 'yes', confidence: 'normal',
  probabilities: [{ value: 'yes', probability: 0.51 }, { value: 'no', probability: 0.49 }] }

it('sends independent questions in one native request and honors a low-probability yes', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ model: 'aiXdecision-test', answers: [answer,
    { ...answer, name: 'read_1', choice: 'no' }], usage: { input_tokens: 123, output_tokens: 0 } })))
  vi.stubGlobal('fetch', fetch)
  const records: unknown[] = []
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test', apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 },
    (kind, data) => records.push({ kind, data }))
  const result = await client({ task: 'Example' }, [question, { ...question, name: 'read_1' }], new AbortController().signal, 'files')
  expect(result).toMatchObject({ ok: true, answers: { read_0: { choice: 'yes' }, read_1: { choice: 'no' } }, inputTokens: 123 })
  const options = fetch.mock.calls[0]?.[1]
  if (typeof options?.body !== 'string') throw new Error('Fixture request must contain a JSON string body')
  expect(JSON.parse(options.body)).toMatchObject({ model: 'aiXdecision-test', input: '{"task":"Example"}', questions: [question, { ...question, name: 'read_1' }] })
  expect(JSON.stringify(records)).not.toContain('private-fixture-key')
  expect(JSON.stringify(records)).toContain('"timeToFirstTokenMs":null')
})

it('leaves duplicate answers unresolved and accepts a Choice with unavailable probabilities', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ answers: [answer, answer,
    { ...answer, name: 'read_1', probabilities: [] }] })))
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test', apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, () => {})
  expect(await client({}, [question, { ...question, name: 'read_1' }], new AbortController().signal, 'files'))
    .toMatchObject({ ok: true, answers: { read_1: { choice: 'yes', probability: null } }, inputTokens: null })
})

it('executes an offered category when probability and usage metadata are absent', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ answers: [{ type: 'choice', name: 'handoff', choice: 'modify' }] })))
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test', apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, () => {})
  const category: Question = { ...question, name: 'handoff', choices: ['modify', 'context', 'test', 'defer'].map(value => ({ value, description: value })) }
  expect(await client({}, [category], new AbortController().signal, 'handoff'))
    .toMatchObject({ ok: true, answers: { handoff: { choice: 'modify', probability: null } }, inputTokens: null })
})

it('reports an invalid response explicitly and redacts the credential in raw output', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  vi.stubGlobal('fetch', async () => new Response('invalid private-fixture-key'))
  const records: unknown[] = []
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test', apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 },
    (kind, data) => records.push({ kind, data }))
  expect(await client({}, [question], new AbortController().signal, 'files')).toMatchObject({ ok: false, inputTokens: null })
  expect(JSON.stringify(records)).not.toContain('private-fixture-key')
})

it.each([
  { status: 503, body: 'temporarily unavailable', error: 'http_503' },
  { status: 200, body: '{}', error: 'invalid_envelope' },
])('retains an explicit service failure %j', async ({ status, body, error }) => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  vi.stubGlobal('fetch', async () => new Response(body, { status }))
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test',
    apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, () => {})
  expect(await client({}, [question], new AbortController().signal, 'files')).toMatchObject({ ok: false, answers: {}, error })
})

it('refuses an oversized complete request and an absent credential before network I/O', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', '')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const route = { endpoint: 'http://localhost/decision', model: 'aiXdecision-test',
    apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 1 }
  const large = createDecisionClient(route, () => {})
  expect(await large({}, [question], new AbortController().signal, 'files')).toMatchObject({ error: 'request_bytes' })
  const missing = createDecisionClient({ ...route, maxRequestBytes: 65536 }, () => {})
  expect(await missing({}, [question], new AbortController().signal, 'files')).toMatchObject({ error: 'missing_credential' })
  expect(fetch).not.toHaveBeenCalled()
})

it('ignores unoffered, malformed, and unknown question answers independently', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ answers: [null, { type: 'score', name: 'read_0' },
    { ...answer, name: 'unknown' }, { ...answer, choice: 'execute' }, { ...answer, name: 'read_1' }], usage: { input_tokens: 'unknown' } })))
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test',
    apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, () => {})
  expect(await client({}, [question, { ...question, name: 'read_1' }], new AbortController().signal, 'files'))
    .toMatchObject({ ok: true, answers: { read_1: { choice: 'yes', probability: 0.51 } }, inputTokens: null })
})

it('propagates caller cancellation and records independent transport errors', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  const records: unknown[] = []
  vi.stubGlobal('fetch', async () => { throw new Error('private-fixture-key rejected connection') })
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test',
    apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, (kind, data) => records.push({ kind, data }))
  expect(await client({}, [question], new AbortController().signal, 'files')).toMatchObject({ error: 'request_failed' })
  const controller = new AbortController()
  const failure = new Error('Fixture caller cancelled')
  controller.abort(failure)
  await expect(client({}, [question], controller.signal, 'files')).rejects.toBe(failure)
  expect(JSON.stringify(records)).not.toContain('private-fixture-key')
})

it('keeps a non-Error transport rejection as a request failure', async () => {
  vi.stubEnv('JEV_FIXTURE_KEY', 'private-fixture-key')
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- external fetch implementations may reject non-Error values
  vi.stubGlobal('fetch', () => Promise.reject('fixture rejection'))
  const client = createDecisionClient({ endpoint: 'http://localhost/decision', model: 'aiXdecision-test',
    apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, maxRequestBytes: 65536 }, () => {})
  expect(await client({}, [question], new AbortController().signal, 'files')).toMatchObject({ error: 'request_failed' })
})
