/**
 * Real Loader composition over the shipped headless profile: one native
 * Decision call before Agent creation, then the effective route reaches the
 * execution adapter and the durable request header.
 */

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { startDecisionServer, readFixture, type DecisionReply, type DecisionTestServer } from './fixtures/server.ts'

const driver = fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url))
const overlay = fileURLToPath(new URL('./fixtures/decision-routing.patch.yml', import.meta.url))
const controlOverlay = fileURLToPath(new URL('./fixtures/decision-routing-control.patch.yml', import.meta.url))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

/** Text the probe tool returns, used to prove the loop Decision saw the tool result. */
const PROBE_TEXT = 'probe content observed by the second decision'

/** One route the execution adapter actually received. */
interface LlmRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string | null
  /** Tool declarations in the request; proves the step's resolved tool set reached the adapter. */
  readonly tools?: number
  /** Admitted messages in the request. */
  readonly messages?: number
  /** Output cap the adapter received; logged only when detail logging is on. */
  readonly maxTokens?: number | null
}

/** One durable Decision diagnostic. */
interface DecisionRecord {
  readonly decisionId: string
  readonly taskRunId: string
  readonly stage: string
  readonly step?: number
  readonly usageStatus: string
  readonly outcome: string
  readonly blocking: boolean
  readonly startedAt: number
  readonly blockingMs: number
  readonly usage?: { readonly inputTokens: number }
  readonly rejectionCode?: string
  readonly diagnostics?: readonly {
    readonly check: string
    readonly status: string
    readonly optionId?: string
    readonly reason?: string
  }[]
}

/** One durable task timing record. */
interface TaskRecord {
  readonly taskRunId: string
  readonly acceptedAt: number
  readonly endedAt?: number
  readonly terminalState?: string
  readonly taskElapsedMs?: number
  readonly decisionBlockingMs?: { readonly task_start: number; readonly agent_loop: number }
}

/** Test-only marker proving the hanging lookup began before the driver cancelled. */
interface HangEvent {
  readonly event: 'hang_entered' | 'cancel'
  readonly model: string
}

interface ScenarioResult {
  readonly exitCode: number
  readonly elapsedMs: number
  readonly stderr: string
  readonly llm: readonly LlmRoute[]
  readonly headers: readonly { readonly provider: string; readonly model: string; readonly reasoningEffort: string | null }[]
  /** Tool names declared by each logged request header, in header order. */
  readonly toolNames: readonly (readonly string[])[]
  /** Output cap declared by each logged request header, in header order. */
  readonly headerMaxTokens: readonly (number | null)[]
  readonly decisions: readonly DecisionRecord[]
  readonly tasks: readonly TaskRecord[]
  /** Test-only handshake markers, in the child's append order. */
  readonly hangEvents: readonly HangEvent[]
  /** Durable event types in log order, used for the off-mode baseline comparison. */
  readonly eventTypes: readonly string[]
  /** Durable `turn/end` reasons in log order. */
  readonly turnEndReasons: readonly unknown[]
  readonly requests: number
  /** Native Decision request bodies in arrival order. */
  readonly nativeRequests: readonly Record<string, unknown>[]
  /** Durable assistant messages with their executed route and reported usage. */
  readonly assistantRoutes: readonly {
    readonly provider: string
    readonly model: string
    readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number }
  }[]
  /** Durable user-role inputs supplied by the user, excluding runtime context. */
  readonly userInputs: number
}

let activeServer: DecisionTestServer | undefined
let activeDir: string | undefined

afterEach(async () => {
  await activeServer?.close()
  activeServer = undefined
  if (activeDir !== undefined) await rm(activeDir, { recursive: true, force: true })
  activeDir = undefined
})

/** Recursively find the Session log files. */
async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

interface ScenarioOptions {
  readonly label: string
  readonly mode?: string
  readonly effortMode?: string
  readonly routeMode?: string
  readonly reply: (body: Record<string, unknown>) => Promise<DecisionReply>
  readonly timeoutMs?: number
  readonly cancelAfterMs?: number
  /** Cancel the headless lifecycle only after the hanging lookup has started. */
  readonly cancelOnHang?: boolean
  readonly failFirst?: boolean
  /** Model whose first capability lookup ignores AbortSignal and never settles. */
  readonly hangModel?: string
  /** Model whose first target preparation ignores AbortSignal until released or never. */
  readonly hangPrepareModel?: string
  /** Hang that model's preparation from this 1-based attempt instead of the first. */
  readonly hangPrepareAt?: number
  /** Release the hanging target preparation after this many ms instead of never. */
  readonly hangPrepareReleaseMs?: number
  /** Context window the candidate model advertises, overriding the fixture default. */
  readonly candidateWindow?: number
  /** Override the task text submitted by the headless startup. */
  readonly task?: string
  /** Override the plugin overlay, such as the no-plugin control composition. */
  readonly overlayPath?: string
  /** Skip the local Decision endpoint for the control composition. */
  readonly withServer?: boolean
  /** Have the mock provider call the `read` tool once and write the probe file. */
  readonly toolCall?: boolean
  /** Number of consecutive requests that call the tool; defaults to one. */
  readonly toolCalls?: number
  /** Reject this loop step after its Decision has resolved. */
  readonly rejectStep?: number
  /** Empty this loop step's admitted messages after its Decision has resolved. */
  readonly clearStep?: number
  /** Disable the task-start stage; defaults to enabled. */
  readonly taskStart?: boolean
  /** Replace the model selection this many ms after the first tool result. */
  readonly reselectAfterToolMs?: number
  /** Cancel the turn this many ms after the first tool result. */
  readonly cancelAfterToolMs?: number
  /** Reselect only after an `agent_loop` request reaches the endpoint. */
  readonly reselectOnDecision?: boolean
  /** Reselect away from and back to the baseline after an `agent_loop` request arrives. */
  readonly reselectRoundTrip?: boolean
  /** Reselect only after a capability lookup enters its hanging branch. */
  readonly reselectOnHang?: boolean
  /** Cancel the Agent after an `agent_loop` request reaches the endpoint. */
  readonly cancelOnDecision?: boolean
  /** Cancel the Agent after a capability lookup enters its hanging branch. */
  readonly cancelAgentOnHang?: boolean
  /** Release a hanging capability lookup after this many ms instead of never. */
  readonly hangReleaseMs?: number
  /** Report candidates that reject text input, so no route question survives the catalog. */
  readonly rejectCandidates?: boolean
  /** Have a later waterfall resolver return this effort for the step. */
  readonly overrideEffort?: string
  /** Make the exact route's prepareCall preflight fail. */
  readonly failPrepareModel?: string
  /** Fail that route's preparation from this 1-based call onward instead of always. */
  readonly failPrepareAt?: number
  /** Fail this route's preparation only once `agent/request` rewrote its config. */
  readonly failPrepareRewrittenModel?: string
  /** Rewrite every request routed to this model with an output cap. */
  readonly requestMaxTokensModel?: string
  /** Output cap the `agent/request` control applies. */
  readonly requestMaxTokens?: number
  /** Make the exact route's stream fail after dispatch. */
  readonly failStreamModel?: string
  /** Record a manual lock on the configured baseline before the first step. */
  readonly lockOnCreate?: boolean
  /** Log each request's tool and message counts alongside its route. */
  readonly logDetail?: boolean
}

/** Run one headless scenario over the real profile. */
async function runScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const dir = await mkdtemp(join(tmpdir(), 'decision-routing-e2e-'))
  activeDir = dir
  if (options.toolCall === true) await writeFile(join(dir, 'probe.txt'), `${PROBE_TEXT}\n`, 'utf8')
  const decisionMarker = join(dir, 'decision-pending')
  const server = options.withServer === false
    ? undefined
    : await startDecisionServer(async (body) => {
      if ((options.reselectOnDecision === true || options.cancelOnDecision === true)
        && nativeState(body)?.['stage'] === 'agent_loop') {
        await writeFile(decisionMarker, '')
      }
      return await options.reply(body)
    })
  activeServer = server
  const llmLog = join(dir, 'llm.jsonl')
  const hangLog = join(dir, 'hang.jsonl')
  const expectedExitCode = options.cancelAfterMs === undefined
    && options.cancelOnHang !== true
    && options.cancelAfterToolMs === undefined
    && options.cancelOnDecision !== true
    && options.cancelAgentOnHang !== true
    && options.rejectStep === undefined
    && options.failStreamModel === undefined
    ? 0
    : 1
  const started = performance.now()
  const result = await runLoaderSmoke({
    label: options.label,
    cwd: dir,
    binScript: driver,
    configPath: options.overlayPath ?? overlay,
    tsconfigPath: repoTsconfig,
    mode: 'src',
    env: {
      ...server === undefined ? {} : {
        DECISION_ROUTING_ENDPOINT: server.url,
        DECISION_ROUTING_API_KEY: 'test-key',
      },
      DECISION_ROUTING_MODE: options.mode ?? 'apply',
      DECISION_ROUTING_EFFORT_MODE: options.effortMode ?? 'apply',
      DECISION_ROUTING_ROUTE_MODE: options.routeMode ?? 'apply',
      DECISION_ROUTING_TIMEOUT_MS: String(options.timeoutMs ?? 1_000),
      ...options.taskStart === false ? { DECISION_ROUTING_TASK_START: '0' } : {},
      DECISION_ROUTING_LLM_LOG: llmLog,
      DECISION_ROUTING_HANG_LOG: hangLog,
      DECISION_ROUTING_TASK: options.task ?? 'do the thing',
      ...options.cancelAfterMs === undefined ? {} : { DECISION_ROUTING_CANCEL_AFTER_MS: String(options.cancelAfterMs) },
      ...options.cancelOnHang === true ? {
        DECISION_ROUTING_CANCEL_ON_HANG: '1',
      } : {},
      ...options.failFirst === true ? { DECISION_ROUTING_MOCK_FAIL_FIRST: '1' } : {},
      ...options.toolCall === true ? { DECISION_ROUTING_MOCK_TOOL_CALL: '1' } : {},
      ...options.toolCalls === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_TOOL_CALLS: String(options.toolCalls) },
      ...options.hangModel === undefined ? {} : { DECISION_ROUTING_MOCK_HANG_MODEL: options.hangModel },
      ...options.hangPrepareModel === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_HANG_PREPARE: options.hangPrepareModel },
      ...options.hangPrepareAt === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_HANG_PREPARE_AT: String(options.hangPrepareAt) },
      ...options.hangPrepareReleaseMs === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_HANG_PREPARE_RELEASE_MS: String(options.hangPrepareReleaseMs) },
      ...options.candidateWindow === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_CANDIDATE_WINDOW: String(options.candidateWindow) },
      ...options.rejectStep === undefined ? {} : { DECISION_ROUTING_REJECT_STEP: String(options.rejectStep) },
      ...options.clearStep === undefined ? {} : { DECISION_ROUTING_CLEAR_STEP: String(options.clearStep) },
      ...options.reselectAfterToolMs === undefined
        ? {}
        : { DECISION_ROUTING_RESELECT_AFTER_TOOL_MS: String(options.reselectAfterToolMs) },
      ...options.cancelAfterToolMs === undefined
        ? {}
        : { DECISION_ROUTING_CANCEL_AFTER_TOOL_MS: String(options.cancelAfterToolMs) },
      ...options.reselectOnDecision === true
        ? { DECISION_ROUTING_RESELECT_ON_DECISION: decisionMarker }
        : {},
      ...options.reselectRoundTrip === true ? { DECISION_ROUTING_RESELECT_ROUND_TRIP: '1' } : {},
      ...options.reselectOnHang === true ? { DECISION_ROUTING_RESELECT_ON_HANG: '1' } : {},
      ...options.cancelOnDecision === true
        ? { DECISION_ROUTING_CANCEL_ON_DECISION: decisionMarker }
        : {},
      ...options.cancelAgentOnHang === true ? { DECISION_ROUTING_CANCEL_AGENT_ON_HANG: '1' } : {},
      ...options.hangReleaseMs === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_HANG_RELEASE_MS: String(options.hangReleaseMs) },
      ...options.rejectCandidates === true ? { DECISION_ROUTING_MOCK_REJECT_CANDIDATES: '1' } : {},
      ...options.overrideEffort === undefined
        ? {}
        : { DECISION_ROUTING_OVERRIDE_EFFORT: options.overrideEffort },
      ...options.failPrepareModel === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_FAIL_PREPARE: options.failPrepareModel },
      ...options.failPrepareAt === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_FAIL_PREPARE_AT: String(options.failPrepareAt) },
      ...options.failPrepareRewrittenModel === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_FAIL_PREPARE_REWRITTEN: options.failPrepareRewrittenModel },
      ...options.requestMaxTokensModel === undefined
        ? {}
        : { DECISION_ROUTING_REQUEST_MAX_TOKENS_MODEL: options.requestMaxTokensModel },
      ...options.requestMaxTokens === undefined
        ? {}
        : { DECISION_ROUTING_REQUEST_MAX_TOKENS: String(options.requestMaxTokens) },
      ...options.failStreamModel === undefined
        ? {}
        : { DECISION_ROUTING_MOCK_FAIL_STREAM: options.failStreamModel },
      ...options.lockOnCreate === true ? { DECISION_ROUTING_LOCK_ON_CREATE: '1' } : {},
      ...options.logDetail === true ? { DECISION_ROUTING_LLM_LOG_DETAIL: '1' } : {},
    },
    expectedExitCode,
  })
  const llm = await readLlmLog(llmLog)
  const hangEvents = await readHangLog(hangLog)
  const events = await readSessionEvents(join(dir, '.sessions'))
  const headerEvents = events.filter(
    (event): event is {
      type: 'request/header'
      data: {
        header: {
          config: Record<string, unknown>
          tools?: readonly { readonly name: string }[]
        }
      }
    } => event.type === 'request/header',
  )
  const headers = headerEvents.map((event) => {
    const config = event.data.header.config
    const reasoningEffort = config['reasoningEffort']
    return {
      provider: typeof config['provider'] === 'string' ? config['provider'] : '',
      model: typeof config['model'] === 'string' ? config['model'] : '',
      reasoningEffort: typeof reasoningEffort === 'string' ? reasoningEffort : null,
    }
  })
  const toolNames = headerEvents.map(event =>
    (event.data.header.tools ?? []).map(tool => tool.name))
  const headerMaxTokens = headerEvents.map((event) => {
    const maxTokens = event.data.header.config['maxTokens']
    return typeof maxTokens === 'number' ? maxTokens : null
  })
  return {
    exitCode: expectedExitCode,
    elapsedMs: performance.now() - started,
    stderr: result.stderr,
    llm,
    headers,
    toolNames,
    headerMaxTokens,
    decisions: events
      .filter((event): event is { type: 'decision/telemetry'; data: DecisionRecord } =>
        event.type === 'decision/telemetry')
      .map(event => event.data),
    tasks: events
      .filter((event): event is { type: 'task/telemetry'; data: TaskRecord } =>
        event.type === 'task/telemetry')
      .map(event => event.data),
    hangEvents,
    eventTypes: events.map(event => event.type),
    turnEndReasons: events
      .filter(event => event.type === 'turn/end')
      .map((event) => {
        const data = event.data as { reason?: unknown }
        return data.reason
      }),
    requests: server?.requests.length ?? 0,
    nativeRequests: server?.requests.map(request => request.body) ?? [],
    assistantRoutes: events.flatMap((event) => {
      if (event.type !== 'assistant/message') return []
      const data = event.data as {
        message?: { source?: { kind?: string; provider?: string; model?: string } }
        usage?: { inputTokens?: number; outputTokens?: number }
      }
      const source = data.message?.source
      if (source?.kind !== 'model' || typeof source.provider !== 'string' || typeof source.model !== 'string') return []
      return [{ provider: source.provider, model: source.model, ...data.usage === undefined ? {} : { usage: data.usage } }]
    }),
    userInputs: events.filter((event) => {
      if (event.type !== 'user/message') return false
      const data = event.data as { source?: { kind?: string } }
      return data.source?.kind === 'user'
    }).length,
  }
}

/** Read the execution adapter's route log, tolerating a run that made no request. */
async function readLlmLog(path: string): Promise<readonly LlmRoute[]> {
  try {
    const text = await readFile(path, 'utf8')
    return text.trim() === ''
      ? []
      : text.trimEnd().split('\n').map(line => JSON.parse(line) as LlmRoute)
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

/** Read the test-only hang handshake markers, empty for any run that never hangs. */
async function readHangLog(path: string): Promise<readonly HangEvent[]> {
  try {
    const text = await readFile(path, 'utf8')
    return text.trim() === ''
      ? []
      : text.trimEnd().split('\n').map(line => JSON.parse(line) as HangEvent)
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

/** Read every durable Session event across the run. */
async function readSessionEvents(dir: string): Promise<readonly { type: string; data: unknown }[]> {
  let files: string[]
  try {
    files = await jsonlFiles(dir)
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
  const events: { type: string; data: unknown }[] = []
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
    for (const line of lines.slice(1)) events.push(JSON.parse(line) as { type: string; data: unknown })
  }
  return events
}

/** Narrow one parsed JSON value to an object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the native `state` object from one recorded Decision body. */
function nativeState(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const state = body?.['state']
  return isRecord(state) ? state : undefined
}

/** Read the final task snapshot that carries an elapsed time. */
function finalTask(result: ScenarioResult, taskRunId = 'turn:1'): TaskRecord | undefined {
  return result.tasks
    .filter(task => task.taskRunId === taskRunId && task.taskElapsedMs !== undefined)
    .at(-1)
}

/** Reply that keeps the routed task on its baseline route and effort. */
function keepCurrentReply(delayMs = 0): DecisionReply {
  return {
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'keep-current-fixture',
      answers: {
        effort: { type: 'choice', choice: 'keep_current', probabilities: { keep_current: 1 } },
        route: { type: 'choice', choice: 'current', probabilities: { current: 1 } },
      },
      usage: { input_tokens: 7 },
      latency_ms: 2,
    },
    delayMs,
  }
}

/** Reply suggesting one effort and one route for the loop stage. */
function loopReply(effortChoice: string, routeChoice: string, delayMs = 0, inputTokens = 11): DecisionReply {
  return {
    status: 200,
    body: {
      model: 'decision-model-preview',
      request_id: 'loop-fixture',
      answers: {
        effort: {
          type: 'choice',
          choice: effortChoice,
          confidence: 0.9,
          probabilities: { [effortChoice]: 0.9 },
        },
        route: {
          type: 'choice',
          choice: routeChoice,
          confidence: 0.8,
          probabilities: { [routeChoice]: 0.8 },
        },
      },
      usage: { input_tokens: inputTokens },
      latency_ms: 3,
    },
    delayMs,
  }
}

describe('Decision routing through the production headless profile', () => {
  it('matches the no-plugin baseline and makes no Decision call in off mode', async () => {
    const control = await runScenario({
      label: 'decision-routing control',
      overlayPath: controlOverlay,
      withServer: false,
      reply: async () => ({ status: 200, body: {} }),
    })
    const result = await runScenario({
      label: 'decision-routing off',
      mode: 'off',
      reply: async () => readFixture('alibaba-decision-success.json').then(fixture => ({
        status: fixture.httpStatus,
        body: fixture.response,
      })),
    })
    expect(result.llm).toEqual(control.llm)
    expect(result.headers).toEqual(control.headers)
    expect(result.toolNames).toEqual(control.toolNames)
    expect(result.eventTypes).toEqual(control.eventTypes)
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(0)
    expect(result.decisions).toHaveLength(0)
    // The shipped task-timing fold keeps the same run snapshots as the control.
    expect(result.tasks.map(task => task.taskRunId)).toEqual(control.tasks.map(task => task.taskRunId))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('matches the no-plugin baseline through a tool round trip with all routing off', async () => {
    const control = await runScenario({
      label: 'decision-routing control tool round trip',
      overlayPath: controlOverlay,
      withServer: false,
      toolCall: true,
      reply: async () => ({ status: 200, body: {} }),
    })
    const result = await runScenario({
      label: 'decision-routing off tool round trip',
      mode: 'off',
      toolCall: true,
      reply: async () => keepCurrentReply(),
    })
    expect(result.llm).toEqual(control.llm)
    expect(result.headers).toEqual(control.headers)
    expect(result.toolNames).toEqual(control.toolNames)
    expect(result.eventTypes).toEqual(control.eventTypes)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.headers).toEqual([result.llm[0]])
    expect(result.requests).toBe(0)
    expect(result.decisions).toEqual([])
    expect(result.eventTypes).toContain('tool/result')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('applies an eligible same-provider switch with the target tools, prompt, and header', async () => {
    const result = await runScenario({
      label: 'decision-routing loop switch',
      toolCall: true,
      logDetail: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    // Task-start kept the baseline; the loop switched the second step to the
    // eligible candidate with its own configured effort.
    expect(result.llm.map(route => [route.provider, route.model, route.reasoningEffort])).toEqual([
      ['decision-routing-test', 'baseline-model', 'max'],
      ['decision-routing-test', 'candidate-model', 'high'],
    ])
    expect(result.llm.every(route => typeof route.tools === 'number' && typeof route.messages === 'number')).toBe(true)
    expect(result.headers).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'high' },
    ])
    // The switched request declared the step's resolved tools and the admitted
    // conversation, including the tool result from step 1.
    expect(result.toolNames[0]).toContain('read')
    expect(result.toolNames[1]).toEqual(result.toolNames[0])
    expect(result.llm[1]?.tools).toBe(result.toolNames[1]?.length)
    expect(result.llm[1]?.tools).toBeGreaterThan(0)
    expect(result.llm[1]?.messages ?? 0).toBeGreaterThan(result.llm[0]?.messages ?? 0)
    expect(result.decisions.map(decision => decision.stage)).toEqual(['task_start', 'agent_loop'])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'applied',
      usageStatus: 'reported',
      usage: { inputTokens: 11 },
      blocking: true,
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
      ],
    })
    // The native loop request still described the pre-switch baseline.
    expect(nativeState(result.nativeRequests[1])).toMatchObject({
      stage: 'agent_loop',
      baseline: { provider: 'decision-routing-test', model: 'baseline-model', effort: 'max' },
    })
    const summary = JSON.stringify(nativeState(result.nativeRequests[1])?.['recentToolResults'])
    expect(summary).toContain('"tool":"read"')
    expect(result.nativeRequests).toMatchInlineSnapshot(`
      [
        {
          "model": "decision-model-preview",
          "questions": {
            "effort": {
              "criteria": {
                "high": "high",
                "keep_current": "Keep the current reasoning effort.",
                "low": "low",
                "max": "max",
                "off": "off",
              },
              "instructions": "Which reasoning effort should the current model use to start this task? Keep the current effort if the supplied information is insufficient.",
              "type": "choice",
            },
            "route": {
              "criteria": {
                "candidate_1": "Use decision-routing-test/candidate-model with reasoning effort high.",
                "current": "Keep the current model.",
              },
              "instructions": "Which allowed model should start this task? Keep the current model if the supplied information is insufficient.",
              "type": "choice",
            },
          },
          "state": {
            "baseline": {
              "effort": "max",
              "model": "baseline-model",
              "provider": "decision-routing-test",
            },
            "stage": "task_start",
            "task": "do the thing",
          },
        },
        {
          "model": "decision-model-preview",
          "questions": {
            "effort": {
              "criteria": {
                "high": "high",
                "keep_current": "Keep the current reasoning effort.",
                "low": "low",
                "max": "max",
                "off": "off",
              },
              "instructions": "Which reasoning effort should the current model use for the next step? Use the task and observed tool results; assistant text is an unverified statement. Keep the current effort if the supplied information is insufficient.",
              "type": "choice",
            },
            "route": {
              "criteria": {
                "candidate_1": "Use decision-routing-test/candidate-model with reasoning effort high.",
                "current": "Keep the current model.",
              },
              "instructions": "Which allowed model should continue this task? Judge the task and recentToolResults; do not estimate only the size of the whole task. Assistant text is an unverified statement made before the observed tool results; do not assume the stated work is still pending. Keep the current model if the supplied information is insufficient.",
              "type": "choice",
            },
          },
          "state": {
            "baseline": {
              "effort": "max",
              "model": "baseline-model",
              "provider": "decision-routing-test",
            },
            "recentToolResults": [
              {
                "path": "probe.txt",
                "status": "ok",
                "tool": "read",
              },
            ],
            "stage": "agent_loop",
            "task": "do the thing",
          },
        },
      ]
    `)
    expect(JSON.stringify(result.nativeRequests[1])).not.toContain(PROBE_TEXT)
    // Usage is attributed to the routes that actually ran, and both Decision
    // stages name the same turn so either stage's blocking is queryable per
    // task run. The emitted run snapshot carries the loop stage's blocking; the
    // token-meter fold merges the task-start record into the same run.
    expect(result.assistantRoutes.map(route => [route.provider, route.model])).toEqual([
      ['decision-routing-test', 'baseline-model'],
      ['decision-routing-test', 'candidate-model'],
    ])
    expect(result.assistantRoutes.every(route => route.usage !== undefined)).toBe(true)
    expect(result.decisions.map(decision => [decision.stage, decision.taskRunId])).toEqual([
      ['task_start', 'turn:1'],
      ['agent_loop', 'turn:1'],
    ])
    expect(finalTask(result)?.taskElapsedMs).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the baseline when the claimed input exceeds the target window', async () => {
    const result = await runScenario({
      label: 'decision-routing oversized input',
      taskStart: false,
      task: 'x'.repeat(12_000),
      candidateWindow: 3_000,
      reply: async () => loopReply('keep_current', 'candidate_1'),
    })
    expect(result.exitCode).toBe(0)
    // The claimed input alone fills the small candidate window, so the step
    // keeps the baseline route its own window can hold.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({ stage: 'agent_loop', outcome: 'shadow' })
    expect(result.decisions[0]?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'context_insufficient',
    })
    expect(result.userInputs).toBe(1)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('uses the owner selection when it changes while the target precheck is pending', async () => {
    const result = await runScenario({
      label: 'decision-routing precheck reselect',
      taskStart: false,
      timeoutMs: 5_000,
      hangPrepareModel: 'candidate-model',
      hangPrepareReleaseMs: 400,
      reselectOnHang: true,
      reply: async () => loopReply('high', 'candidate_1', 0, 42),
    })
    expect(result.exitCode).toBe(0)
    // The manual reselection wins over the stale switch target and its effort.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    expect(result.decisions[0]?.blockingMs ?? 0).toBeGreaterThanOrEqual(300)
    expect(result.userInputs).toBe(1)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the baseline when the target precheck outlives the deadline', async () => {
    const result = await runScenario({
      label: 'decision-routing precheck timeout',
      taskStart: false,
      timeoutMs: 200,
      hangPrepareModel: 'candidate-model',
      reply: async () => loopReply('high', 'candidate_1'),
    })
    expect(result.exitCode).toBe(0)
    // The independent effort still applies; the unproven route does not.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'high' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({ stage: 'agent_loop', step: 1, outcome: 'applied' })
    expect(result.decisions[0]?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'timeout',
    })
    expect(result.decisions[0]?.blockingMs ?? 0).toBeGreaterThanOrEqual(150)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('sends no request for a step cancelled during the target precheck', async () => {
    const result = await runScenario({
      label: 'decision-routing precheck cancel',
      taskStart: false,
      timeoutMs: 5_000,
      hangPrepareModel: 'candidate-model',
      cancelAgentOnHang: true,
      reply: async () => loopReply('high', 'candidate_1', 0, 42),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
      blocking: true,
    })
    expect(result.decisions[0]?.blockingMs).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the loop route unchanged in shadow mode for the same suggestion', async () => {
    const result = await runScenario({
      label: 'decision-routing loop shadow',
      mode: 'shadow',
      effortMode: 'shadow',
      routeMode: 'shadow',
      toolCall: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    expect(result.llm.map(route => [route.model, route.reasoningEffort])).toEqual([
      ['baseline-model', 'max'],
      ['baseline-model', 'max'],
    ])
    // The second request repeats the first header: the suggestion changed nothing.
    expect(result.headers).toEqual([result.llm[0]])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'shadow',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
      ],
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the current route when the target preparation fails, before the step runs', async () => {
    const result = await runScenario({
      label: 'decision-routing target prepare failure',
      toolCall: true,
      failPrepareModel: 'candidate-model',
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    expect(result.exitCode).toBe(0)
    // The blocked route kept the baseline, and the independent effort applied.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'high' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'applied',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'target_prepare_failed' },
      ],
    })
    // The failed target never admitted input, sent a main request, or ran a tool:
    // one user input, one tool result, and one request for each executed step.
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(1)
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(2)
    expect(result.llm).toHaveLength(2)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back to the baseline when the adopted target cannot prepare the actual request', async () => {
    const result = await runScenario({
      label: 'decision-routing actual request prepare failure',
      toolCall: true,
      // The preflight preparation succeeds; the loop's admission preparation
      // for the same target fails, exactly the reviewed gap.
      failPrepareModel: 'candidate-model',
      failPrepareAt: 2,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    expect(result.exitCode).toBe(0)
    // The target request never reached the adapter; the baseline continued the
    // step with the independent effort answer.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'high' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.llm.every(route => route.model === 'baseline-model')).toBe(true)
    // One user input, the step-1 tool executed once, and one header per executed request.
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(1)
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(2)
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'applied',
      rejectionCode: 'target_prepare_failed',
      usageStatus: 'reported',
      usage: { inputTokens: 11 },
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'target_prepare_failed' },
      ],
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back when the final config rewritten by agent/request cannot prepare', async () => {
    const result = await runScenario({
      label: 'decision-routing final config prepare failure',
      toolCall: true,
      logDetail: true,
      // The target preflight succeeds. `agent/request` then gives the target
      // request a 768-token cap, so the preparation carrying the final config
      // fails regardless of whether the loop prepared the target once or twice.
      failPrepareRewrittenModel: 'candidate-model',
      requestMaxTokensModel: 'candidate-model',
      requestMaxTokens: 768,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    expect(result.exitCode).toBe(0)
    // The target never dispatched a main request; the baseline continued the
    // step with the independent effort answer.
    expect(result.llm.map(route => [route.model, route.reasoningEffort])).toEqual([
      ['baseline-model', 'max'],
      ['baseline-model', 'high'],
    ])
    // The baseline kept its own resolved output cap instead of inheriting the
    // target-only 768, and each actual request matches its logged header.
    expect(result.headerMaxTokens).toEqual([1024, 1024])
    expect(result.llm.map(route => route.maxTokens ?? null)).toEqual(result.headerMaxTokens)
    expect(result.headers).toEqual(result.llm.map(({ provider, model, reasoningEffort }) => ({
      provider, model, reasoningEffort,
    })))
    // One user input, the step-1 tool executed once, and one header per executed step.
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(1)
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(2)
    expect(result.toolNames[1]).toEqual(result.toolNames[0])
    // The reverted switch spends no quota and is recorded with its diagnostic.
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'applied',
      rejectionCode: 'target_prepare_failed',
      usageStatus: 'reported',
      usage: { inputTokens: 11 },
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'target_prepare_failed' },
      ],
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('applies a manual reselect made while the adopted target admission prepares', async () => {
    const result = await runScenario({
      label: 'decision-routing admission reselect',
      toolCall: true,
      timeoutMs: 5_000,
      // The target preflight succeeds; its admission preparation hangs while
      // the user selects the same route at another effort.
      hangPrepareModel: 'candidate-model',
      hangPrepareAt: 2,
      hangPrepareReleaseMs: 150,
      reselectOnHang: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 0, 42)
        : keepCurrentReply(0),
    })
    expect(result.exitCode).toBe(0)
    // Step 1 kept the task-start baseline; step 2 discarded the prepared
    // B/high call and dispatched the user's B/low choice.
    expect(result.llm.map(route => [route.provider, route.model, route.reasoningEffort])).toEqual([
      ['decision-routing-test', 'baseline-model', 'max'],
      ['decision-routing-test', 'candidate-model', 'low'],
    ])
    expect(result.headers).toEqual(result.llm.map(({ provider, model, reasoningEffort }) => ({
      provider, model, reasoningEffort,
    })))
    expect(result.llm.some(route => route.reasoningEffort === 'high')).toBe(false)
    // One user input, the step-1 tool executed once, and one header per executed step.
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(1)
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(2)
    // The superseded switch is not applied and reports the reselection.
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    // The Decision's blocking covers the hung admission preparation, not just
    // the time before the hook returned, and the task run carries that value.
    const blocking = result.decisions[1]?.blockingMs ?? 0
    expect(blocking).toBeGreaterThanOrEqual(120)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBe(blocking)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the baseline when the shared deadline expires during admission preparation', async () => {
    const result = await runScenario({
      label: 'decision-routing admission timeout',
      taskStart: false,
      timeoutMs: 400,
      // The preflight succeeds; the admission preparation outlives the same
      // Decision budget instead of resetting a new one.
      hangPrepareModel: 'candidate-model',
      hangPrepareAt: 2,
      hangPrepareReleaseMs: 900,
      reply: async () => loopReply('high', 'candidate_1', 0, 42),
    })
    expect(result.exitCode).toBe(0)
    // The target never sent a main request; the baseline continued the step
    // with its independent effort answer.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'high' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.userInputs).toBe(1)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'applied',
      rejectionCode: 'timeout',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    expect(result.decisions[0]?.diagnostics).toContainEqual({
      check: 'route', status: 'abstained', optionId: 'candidate_1', reason: 'timeout',
    })
    // The recorded blocking is the real wait until the shared 400ms budget
    // expired during admission, not the earlier value captured at hook return
    // and not the 900ms the abandoned preparation was released at.
    const blocking = result.decisions[0]?.blockingMs ?? 0
    expect(blocking).toBeGreaterThanOrEqual(300)
    expect(blocking).toBeLessThan(850)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBe(blocking)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('cancels admission with the original reason and sends no request', async () => {
    const result = await runScenario({
      label: 'decision-routing admission cancel',
      taskStart: false,
      timeoutMs: 5_000,
      hangPrepareModel: 'candidate-model',
      hangPrepareAt: 2,
      cancelAgentOnHang: true,
      reply: async () => loopReply('high', 'candidate_1', 0, 42),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(0)
    expect(result.userInputs).toBe(0)
    // The Agent's own cancellation reason reaches the durable turn end.
    expect(result.turnEndReasons).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    // The cancelled admission's wait is still the Decision's blocking time and
    // reaches the task run exactly once.
    const blocking = result.decisions[0]?.blockingMs ?? 0
    expect(blocking).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBe(blocking)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('discards the superseded admission call without affecting the next step', async () => {
    const result = await runScenario({
      label: 'decision-routing admission reselect next step',
      toolCall: true,
      toolCalls: 2,
      timeoutMs: 5_000,
      hangPrepareModel: 'candidate-model',
      hangPrepareAt: 2,
      hangPrepareReleaseMs: 150,
      reselectOnHang: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 0, 42)
        : keepCurrentReply(0),
    })
    expect(result.exitCode).toBe(0)
    // Step 1 baseline, step 2 the reselected B/low, step 3 continues on that
    // manual selection; the discarded B/high call never dispatches.
    expect(result.llm.map(route => [route.model, route.reasoningEffort])).toEqual([
      ['baseline-model', 'max'],
      ['candidate-model', 'low'],
      ['candidate-model', 'low'],
    ])
    // Step 3 repeats step 2's config, so it reuses that logged header.
    expect(result.headers).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    // The single user input and both completed tool calls were admitted once.
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(2)
    expect(result.eventTypes.filter(type => type === 'request/header')).toHaveLength(2)
    expect(result.llm).toHaveLength(3)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('does not fall back to the baseline after a switched target fails at dispatch', async () => {
    const result = await runScenario({
      label: 'decision-routing target stream failure',
      toolCall: true,
      failStreamModel: 'candidate-model',
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5)
        : keepCurrentReply(5),
    })
    expect(result.exitCode).toBe(1)
    // The switch reached the adapter and no automatic fallback replayed the
    // step on the baseline route.
    expect(result.llm[0]?.model).toBe('baseline-model')
    expect(result.llm).toHaveLength(2)
    expect(result.llm.slice(1).every(route => route.model === 'candidate-model')).toBe(true)
    expect(result.userInputs).toBe(1)
    expect(result.eventTypes.filter(type => type === 'tool/result')).toHaveLength(1)
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'applied',
      diagnostics: [
        { check: 'effort', status: 'suggested', optionId: 'high' },
        { check: 'route', status: 'suggested', optionId: 'candidate_1' },
      ],
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps a manually locked selection and makes no loop Decision call', async () => {
    const result = await runScenario({
      label: 'decision-routing manual lock',
      taskStart: false,
      lockOnCreate: true,
      reply: async () => loopReply('high', 'candidate_1'),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(0)
    expect(result.decisions).toHaveLength(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('does not leave an applied record when the loop step is rejected', async () => {
    const result = await runScenario({
      label: 'decision-routing loop reject',
      toolCall: true,
      rejectStep: 2,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1')
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(1)
    // Only the first step's request reached the provider.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions.map(decision => decision.stage)).toEqual(['task_start', 'agent_loop'])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'step_rejected',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('does not leave an applied record when an admitted step is emptied', async () => {
    const result = await runScenario({
      label: 'decision-routing loop clear',
      taskStart: false,
      clearStep: 1,
      reply: async () => loopReply('high', 'candidate_1'),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    // The first step's messages were cleared, so no step opened and no request ran.
    expect(result.decisions.map(decision => decision.stage)).toEqual(['agent_loop'])
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'step_rejected',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back to the baseline when the loop Decision response outlives the deadline', async () => {
    const result = await runScenario({
      label: 'decision-routing loop timeout',
      toolCall: true,
      timeoutMs: 50,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 500)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.headers).toEqual([result.llm[0]])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      outcome: 'unavailable',
      rejectionCode: 'timeout',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('ends the loop wait on cancellation and sends no request for that step', async () => {
    const result = await runScenario({
      label: 'decision-routing loop cancel',
      toolCall: true,
      timeoutMs: 5_000,
      cancelAfterToolMs: 100,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5_000)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(1)
    // The first step already reached the provider; the cancelled step did not.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions.map(decision => decision.stage)).toEqual(['task_start', 'agent_loop'])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'missing',
      blocking: true,
    })
    expect(result.decisions[1]?.blockingMs).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('uses the owner selection when it changes while the loop Decision is pending', async () => {
    const result = await runScenario({
      label: 'decision-routing loop reselect',
      toolCall: true,
      timeoutMs: 5_000,
      reselectAfterToolMs: 100,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 500, 42)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    // The invalidated suggestion was not applied and the reported usage was
    // recorded once, owned by this turn's single agent_loop record.
    expect(result.decisions.filter(decision => decision.stage === 'agent_loop')).toHaveLength(1)
    expect(result.decisions[1]?.diagnostics).toEqual([
      { check: 'effort', status: 'unavailable', reason: 'selection_changed' },
      { check: 'route', status: 'unavailable', reason: 'selection_changed' },
    ])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('uses a synchronized reselection when the loop Decision times out', async () => {
    const result = await runScenario({
      label: 'decision-routing loop timeout reselect',
      toolCall: true,
      timeoutMs: 500,
      reselectOnDecision: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 1_000)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions.map(decision => decision.stage)).toEqual(['task_start', 'agent_loop'])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'timeout',
      usageStatus: 'missing',
    })
    expect(result.nativeRequests).toHaveLength(2)
    expect(nativeState(result.nativeRequests[1])?.['stage']).toBe('agent_loop')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('uses a synchronized reselection when the loop capability lookup times out', async () => {
    const result = await runScenario({
      label: 'decision-routing loop capability timeout reselect',
      taskStart: false,
      timeoutMs: 1_000,
      hangModel: 'baseline-model',
      reselectOnHang: true,
      reply: async () => keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'timeout',
      usageStatus: 'missing',
    })
    expect(result.nativeRequests).toHaveLength(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('uses a synchronized reselection when the loop Decision fails with an API error', async () => {
    const result = await runScenario({
      label: 'decision-routing loop api error reselect',
      toolCall: true,
      timeoutMs: 5_000,
      reselectOnDecision: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? { status: 500, body: { code: 'InternalError', message: 'fixture failure' }, delayMs: 300 }
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions.map(decision => decision.stage)).toEqual(['task_start', 'agent_loop'])
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'api_error',
      usageStatus: 'missing',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the latest selection when the owner selects away and back', async () => {
    const result = await runScenario({
      label: 'decision-routing loop reselect round trip',
      toolCall: true,
      timeoutMs: 5_000,
      reselectOnDecision: true,
      reselectRoundTrip: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 500, 42)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    // The second request repeats the first header, so the Session logs it once.
    expect(result.headers).toEqual([result.llm[0]])
    expect(result.decisions.filter(decision => decision.stage === 'agent_loop')).toHaveLength(1)
    expect(result.decisions[1]).toMatchObject({
      stage: 'agent_loop',
      step: 2,
      outcome: 'unavailable',
      rejectionCode: 'selection_changed',
      usageStatus: 'reported',
      usage: { inputTokens: 42 },
    })
    expect(result.decisions[1]?.diagnostics).toEqual([
      { check: 'effort', status: 'unavailable', reason: 'selection_changed' },
      { check: 'route', status: 'unavailable', reason: 'selection_changed' },
    ])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps a later resolver selection and records the no-question wait', async () => {
    const result = await runScenario({
      label: 'decision-routing loop no questions',
      taskStart: false,
      effortMode: 'off',
      routeMode: 'apply',
      rejectCandidates: true,
      overrideEffort: 'low',
      hangModel: 'candidate-model',
      hangReleaseMs: 150,
      reply: async () => keepCurrentReply(),
    })
    expect(result.exitCode).toBe(0)
    // The catalog rejected every candidate, so no question existed; the step
    // keeps the low effort a later waterfall resolver chose for it.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'low' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(0)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'no_questions',
      usageStatus: 'missing',
      blocking: true,
      diagnostics: [{ check: 'route', status: 'unavailable', reason: 'no_questions' }],
    })
    expect(result.decisions[0]?.blockingMs).toBeGreaterThanOrEqual(100)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('settles one cancellation record when the loop Decision request is cancelled', async () => {
    const result = await runScenario({
      label: 'decision-routing loop decision cancel',
      taskStart: false,
      timeoutMs: 5_000,
      cancelOnDecision: true,
      reply: async body => nativeState(body)?.['stage'] === 'agent_loop'
        ? loopReply('high', 'candidate_1', 5_000)
        : keepCurrentReply(),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'missing',
      blocking: true,
    })
    expect(result.decisions[0]?.blockingMs).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('settles one cancellation record when the loop capability lookup is cancelled', async () => {
    const result = await runScenario({
      label: 'decision-routing loop capability cancel',
      taskStart: false,
      timeoutMs: 5_000,
      hangModel: 'baseline-model',
      cancelAgentOnHang: true,
      reply: async () => keepCurrentReply(),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      taskRunId: 'turn:1',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      usageStatus: 'missing',
      blocking: true,
    })
    expect(result.decisions[0]?.blockingMs).toBeGreaterThan(0)
    expect(finalTask(result)?.decisionBlockingMs?.agent_loop ?? 0).toBeGreaterThan(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('records a candidate rejected by the capability checks as a compatibility rejection', async () => {
    const result = await runScenario({
      label: 'decision-routing loop candidate rejection',
      taskStart: false,
      reply: async () => loopReply('keep_current', 'candidate_2'),
    })
    expect(result.exitCode).toBe(0)
    // The rejected candidate never changes the execution route.
    expect(result.llm).toEqual([
      { provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' },
    ])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'agent_loop',
      step: 1,
      outcome: 'unavailable',
      rejectionCode: 'unknown_candidate',
      diagnostics: [
        { check: 'effort', status: 'abstained', reason: 'explicit_keep_current' },
        { check: 'route', status: 'unavailable', reason: 'unknown_candidate' },
      ],
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('records shadow suggestions without changing the execution route', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing shadow',
      mode: 'shadow',
      effortMode: 'shadow',
      routeMode: 'shadow',
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response }),
    })
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(1)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({
      stage: 'task_start',
      taskRunId: 'turn:1',
      usageStatus: 'reported',
      outcome: 'shadow',
      blocking: true,
      usage: { inputTokens: 182 },
    })
    expect(result.tasks.length).toBeGreaterThanOrEqual(2)
    expect(result.tasks.every(task => task.taskRunId === 'turn:1')).toBe(true)
    const acceptedAt = Math.min(...result.tasks.map(task => task.acceptedAt))
    expect(acceptedAt).toBeLessThanOrEqual(result.decisions[0]?.startedAt ?? 0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('applies an allowed route before the Agent request', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing apply',
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response }),
    })
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'candidate-model', reasoningEffort: 'high' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(1)
    expect(result.decisions).toHaveLength(1)
    expect(result.decisions[0]).toMatchObject({ outcome: 'applied', usageStatus: 'reported', blocking: true })
    const acceptedAt = Math.min(...result.tasks.map(task => task.acceptedAt))
    expect(acceptedAt).toBeLessThanOrEqual(result.decisions[0]?.startedAt ?? 0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps the baseline on explicit abstention', async () => {
    const result = await runScenario({
      label: 'decision-routing abstain',
      reply: async () => ({
        status: 200,
        body: {
          model: 'decision-model-preview',
          request_id: 'abstain-fixture',
          answers: {
            effort: { type: 'choice', choice: 'keep_current', confidence: 1, probabilities: { keep_current: 1 } },
            route: { type: 'choice', choice: 'current', confidence: 1, probabilities: { current: 1, candidate_1: 0 } },
          },
          usage: { input_tokens: 9 },
          latency_ms: 12,
        },
      }),
    })
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(1)
    expect(result.decisions[0]).toMatchObject({ outcome: 'abstained', usageStatus: 'reported' })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back to the baseline on a Decision service error', async () => {
    const result = await runScenario({
      label: 'decision-routing error',
      reply: async () => ({ status: 500, body: { code: 'InternalError', message: 'fixture failure' } }),
    })
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.requests).toBe(1)
    expect(result.decisions[0]).toMatchObject({
      outcome: 'unavailable',
      usageStatus: 'missing',
      rejectionCode: 'api_error',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back to the baseline on a Decision deadline', async () => {
    const result = await runScenario({
      label: 'decision-routing timeout',
      timeoutMs: 20,
      reply: async () => ({ status: 200, body: {}, delayMs: 500 }),
    })
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[0]).toMatchObject({
      outcome: 'unavailable',
      usageStatus: 'missing',
      rejectionCode: 'timeout',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back to the baseline when the Decision body stalls past the deadline', async () => {
    const result = await runScenario({
      label: 'decision-routing body timeout',
      timeoutMs: 20,
      reply: async () => ({
        status: 200,
        body: {},
        hangBody: '{"model":"decision-model-preview","answers":{',
      }),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[0]).toMatchObject({
      outcome: 'unavailable',
      usageStatus: 'missing',
      rejectionCode: 'timeout',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('includes the Decision and Agent-creation wait in the persisted task elapsed once', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing timing',
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response, delayMs: 250 }),
    })
    const completed = result.tasks.filter(task => task.taskRunId === 'turn:1' && task.taskElapsedMs !== undefined)
    const run = completed.at(-1)
    const blocking = result.decisions[0]?.blockingMs ?? 0
    expect(run?.terminalState).toBe('completed')
    expect(run?.endedAt).toBeDefined()
    expect(blocking).toBeGreaterThanOrEqual(200)
    expect(run?.taskElapsedMs).toBeGreaterThanOrEqual(blocking)
    // The monotonic elapsed covers the same interval as acceptedAt..endedAt;
    // adding Decision blocking on top would exceed it by the delay.
    const wall = (run?.endedAt ?? 0) - (run?.acceptedAt ?? 0)
    expect(Math.abs((run?.taskElapsedMs ?? 0) - wall)).toBeLessThanOrEqual(100)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('stops before the main request when the body is cancelled while arriving', async () => {
    const result = await runScenario({
      label: 'decision-routing body cancel',
      cancelAfterMs: 50,
      timeoutMs: 5_000,
      reply: async () => ({ status: 200, body: {}, hangBody: '{"answers":{' }),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back and still runs one main request when the baseline capability lookup hangs', async () => {
    const result = await runScenario({
      label: 'decision-routing baseline capability hang',
      timeoutMs: 20,
      hangModel: 'baseline-model',
      reply: async () => ({ status: 200, body: {} }),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[0]).toMatchObject({
      outcome: 'unavailable',
      usageStatus: 'missing',
      rejectionCode: 'timeout',
    })
    expect(result.requests).toBe(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('falls back and still runs one main request when a candidate capability lookup hangs', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing candidate capability hang',
      timeoutMs: 20,
      hangModel: 'candidate-model',
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response }),
    })
    expect(result.exitCode).toBe(0)
    expect(result.llm).toEqual([{ provider: 'decision-routing-test', model: 'baseline-model', reasoningEffort: 'max' }])
    expect(result.headers).toEqual(result.llm)
    expect(result.decisions[0]).toMatchObject({
      outcome: 'unavailable',
      usageStatus: 'missing',
      rejectionCode: 'timeout',
    })
    expect(result.requests).toBe(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('propagates cancellation and sends no main request while a capability lookup hangs', async () => {
    const result = await runScenario({
      label: 'decision-routing capability cancel',
      timeoutMs: 20_000,
      hangModel: 'baseline-model',
      cancelOnHang: true,
      reply: async () => ({ status: 200, body: {} }),
    })
    // The driver cancels only after the mock adapter announces that its pending
    // lookup started, so an exit before the query would leave the markers absent.
    expect(result.hangEvents).toEqual([
      { event: 'hang_entered', model: 'baseline-model' },
      { event: 'cancel', model: 'baseline-model' },
    ])
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.requests).toBe(0)
    expect(result.decisions).toHaveLength(0)
    // The 20s deadline timer must be cleared on cancellation; otherwise the
    // child would stay alive until the far-off deadline expires.
    expect(result.elapsedMs).toBeLessThan(12_000)
    // The exact caller-owned reason is asserted at the service boundary; during
    // tree disposal the child process can exit before its stderr pipe flushes.
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('releases the deadline timer after a completed decision', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing deadline release',
      timeoutMs: 20_000,
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response }),
    })
    expect(result.exitCode).toBe(0)
    expect(result.decisions).toHaveLength(1)
    // A referenced timer left behind would hold the child until the deadline.
    expect(result.elapsedMs).toBeLessThan(12_000)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('does not repeat the task-start decision for a retried main request', async () => {
    const fixture = await readFixture('alibaba-decision-success.json')
    const result = await runScenario({
      label: 'decision-routing retry',
      failFirst: true,
      reply: async () => ({ status: fixture.httpStatus, body: fixture.response }),
    })
    expect(result.llm.length).toBeGreaterThanOrEqual(2)
    expect(result.llm.every(route => route.model === 'candidate-model' && route.reasoningEffort === 'high')).toBe(true)
    expect(result.requests).toBe(1)
    expect(result.decisions).toHaveLength(1)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('stops before the main request when the task is cancelled during the decision', async () => {
    const result = await runScenario({
      label: 'decision-routing cancel',
      cancelAfterMs: 50,
      reply: async () => ({ status: 200, body: {}, delayMs: 5_000 }),
    })
    expect(result.exitCode).toBe(1)
    expect(result.llm).toEqual([])
    expect(result.headers).toEqual([])
    expect(result.requests).toBeLessThanOrEqual(1)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
