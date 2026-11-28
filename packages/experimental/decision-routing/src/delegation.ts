/** Host-side execution of one work-intent segment selected by Decision. */

import { exec, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, ReasoningEffortId, TokenUsage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { ResolvedDelegationConfig, ResolvedSegmentBudget } from './config.ts'
import type {
  DecisionCandidateConfig,
  DecisionDelegationOutcome,
  DecisionIntentClarity,
  DecisionSegmentDelivery,
  DecisionSegmentRequest,
  DecisionSegmentSettlement,
  DecisionSegmentSettlementKind,
  DecisionSegmentStop,
  DecisionSegmentStopClass,
  DecisionSegmentToolFact,
} from './types.ts'
import type { SessionSignals } from './signals.ts'

const runCommand = promisify(exec)
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'])
const IGNORED_SUFFIXES = ['.pyc', '.pyo']

/** Identical tool calls allowed before the host treats the executor as looping. */
const REPEATED_CALL_LIMIT = 4

/** Longest final answer the host hands to the parent; the marker states the omission. */
const ANSWER_MAX_CHARS = 4_000

/** Most settled tool calls named in one settlement. */
const DELIVERY_TOOL_LIMIT = 12

/** One task run's accumulated executor usage, shared by every segment. */
interface SegmentLedger {
  requests: number
  tokens: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'decision-delegation': { kind: 'decision-delegation' }
    'decision-settlement': { kind: 'decision-settlement' }
  }
}

/**
 * Build the single user-role message that hands one settlement to the parent.
 *
 * The Agent Loop's pre-step boundary accepts messages, so this is the only
 * channel a settlement uses: the parent sees it once, in the step it resumes.
 * @param text - complete settlement text.
 * @returns the identified, immutable user message to claim for that step.
 */
export function createSettlementMessage(text: string): UserMessage {
  return createUserMessage({
    source: { kind: 'decision-settlement' },
    content: [{ type: 'text', text }],
  })
}

interface SubagentRuntimePort {
  startActivation(spec: Record<string, unknown>): Promise<{
    readonly childId: string
    readonly result: Promise<{ readonly output: readonly ContentBlock[]; readonly stopReason: string; readonly diagnostic?: string }>
    dispose(): Promise<void>
  }>
}

/** One candidate the parent may hand the declared segment to. */
export interface DelegationOption {
  /** Option key carried by the Decision suggestion. */
  readonly optionKey: string
  /** The allowlisted candidate a chosen option starts. */
  readonly candidate: DecisionCandidateConfig
}

interface FileState {
  readonly content: Buffer
  readonly hash: string
}

type FileSnapshot = ReadonlyMap<string, FileState>

export interface WorkIntent {
  readonly text: string
  readonly acceptance: string
}

/** Why the host stopped a still-running executor. */
type SegmentStop = 'request_budget' | 'token_budget' | 'repeated_tool_call' | 'host_timeout'

/** The two child facts the budget monitor needs from a Session event. */
export type SegmentObservation =
  | { readonly kind: 'response'; readonly usage?: TokenUsage | undefined }
  | { readonly kind: 'tool-call'; readonly name: string; readonly argumentDigest: string }

/** What the explicit segment tool supplied beyond a loop work-intent line. */
export interface ExplicitSegment {
  readonly request: DecisionSegmentRequest
  /** Repository-relative path prefixes changes must stay inside. */
  readonly scopePrefixes: readonly string[]
  readonly budget: ResolvedSegmentBudget
  readonly artifactDir: string | undefined
  /**
   * Where the package came from. `tool` is the parent's explicit declaration;
   * `host` is the automatic trigger's package built from the pending call, which
   * declares an empty acceptance when the parent stated no check command.
   */
  readonly origin?: 'tool' | 'host'
}

/**
 * Per-response executor budget. The host feeds it every child response and tool
 * call and stops the child when a segment or task-run limit is reached; usage
 * the runtime does not report stays unknown instead of being counted as zero.
 */
export class SegmentRunMonitor {
  requests = 0
  tokens = 0
  unknownUsage = 0
  private readonly calls = new Map<string, number>()
  private stopped = false

  /**
   * @param budget - per-segment and per-task-run limits.
   * @param ledger - usage this task run already accumulated across segments.
   */
  constructor(private readonly budget: ResolvedSegmentBudget, private readonly ledger: SegmentLedger) {}

  /** Fold one child observation and report a stop condition the host must act on. */
  observe(observation: SegmentObservation): SegmentStop | undefined {
    if (this.stopped) return undefined
    const stop = this.fold(observation)
    if (stop !== undefined) this.stopped = true
    return stop
  }

  private fold(observation: SegmentObservation): SegmentStop | undefined {
    switch (observation.kind) {
      case 'response':
        this.requests += 1
        this.ledger.requests += 1
        if (this.requests >= this.budget.maxRequests) return 'request_budget'
        if (this.ledger.requests >= this.budget.maxRequestsPerTask) return 'request_budget'
        this.readUsage(observation.usage)
        if (this.tokens >= this.budget.maxTokens) return 'token_budget'
        if (this.ledger.tokens >= this.budget.maxTokensPerTask) return 'token_budget'
        return undefined
      case 'tool-call': {
        const key = `${observation.name}\u0000${observation.argumentDigest}`
        const seen = (this.calls.get(key) ?? 0) + 1
        this.calls.set(key, seen)
        return seen >= REPEATED_CALL_LIMIT ? 'repeated_tool_call' : undefined
      }
    }
  }

  private readUsage(usage: TokenUsage | undefined): void {
    if (usage === undefined) {
      this.unknownUsage += 1
      return
    }
    const tokens = usage.totalTokens ?? usage.inputTokens + usage.outputTokens
      + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    this.tokens += tokens
    this.ledger.tokens += tokens
  }
}

/**
 * Build the stable option key for one submitted candidate.
 * @param candidateId - candidate id exactly as the plugin configuration declares it.
 * @returns the key a Decision suggestion carries for that candidate.
 */
export function delegationOptionKey(candidateId: string): string {
  return `delegate:${candidateId}`
}

/**
 * Read the candidate id back out of a host-issued option key.
 * @param key - option key from a Decision suggestion.
 * @returns the candidate id, or undefined when the key is not one this host issued.
 */
export function parseDelegationOption(key: string): { readonly candidateId: string } | undefined {
  const match = /^delegate:([^:]+)$/.exec(key)
  return match?.[1] === undefined ? undefined : { candidateId: match[1] }
}

/** Owns candidate eligibility, shared-workspace execution, verification, and audit. */
export class DelegationController {
  private readonly budgets = new WeakMap<Session, number>()
  /** Executor requests and tokens this task run already spent across segments. */
  private readonly ledgers = new WeakMap<Session, SegmentLedger>()
  private readonly disposedAgents = new WeakSet<Agent>()
  /** Live segment budget monitors keyed by the child Session id. */
  private readonly segmentRuns = new Map<string, {
    readonly monitor: SegmentRunMonitor
    readonly stop: (reason: SegmentStop) => void
    /** Events observed while the run was live; the artifact and settlement evidence. */
    readonly events: SessionEvent[]
  }>()
  /** Step open right now per Session; a completion notice is only valid inside one. */
  private readonly openSteps = new WeakMap<Session, { readonly turn: number; readonly step: number }>()
  /**
   * Completion notices that arrived before their step opened. A loop Decision
   * resolves between `step/end` and `step/start`, so writing the notice there
   * would put a developer message outside any open step, which the Session
   * format rejects; it waits for the `step/start` naming that turn and step.
   */
  private readonly pendingNotices = new WeakMap<Session, {
    readonly turn: number
    readonly step: number
    readonly agent: Agent
    readonly message: ReturnType<typeof createDeveloperMessage>
  }>()

  constructor(private readonly ctx: Context, private readonly config: ResolvedDelegationConfig) {
    ctx.on('agent/disposed', ({ agent }) => { this.disposedAgents.add(agent) })
    ctx.on('session/event', (session, event) => {
      const run = this.segmentRuns.get(String(session.id))
      if (run !== undefined) {
        run.events.push(event)
        const observation = segmentObservationOf(event)
        const reason = observation === undefined ? undefined : run.monitor.observe(observation)
        if (reason !== undefined) run.stop(reason)
      }
      switch (event.type) {
        case 'step/start':
          this.openSteps.set(session, { turn: event.data.turn, step: event.data.step })
          this.flushNotice(session)
          return
        case 'turn/end':
          this.openSteps.delete(session)
          this.pendingNotices.delete(session)
          return
        case 'turn/start':
        case 'step/end':
          this.openSteps.delete(session)
          return
        default:
          return
      }
    })
  }

  /** Write one completion notice, or hold it until its step opens. */
  private deliverNotice(session: Session): void {
    const pending = this.pendingNotices.get(session)
    const open = this.openSteps.get(session)
    if (pending === undefined || open === undefined) return
    if (open.turn !== pending.turn || open.step !== pending.step) return
    this.pendingNotices.delete(session)
    if (this.disposedAgents.has(pending.agent)) return
    // The flush runs inside the `step/start` append, so the write is deferred
    // one microtask: the Session surface then takes the notice as its own
    // event, before this step's request is prepared.
    queueMicrotask(() => {
      if (this.disposedAgents.has(pending.agent)) return
      if (this.openSteps.get(session)?.step !== pending.step) return
      try {
        session.append('developer/message', {
          turn: pending.turn,
          step: pending.step,
          message: pending.message,
        }, { surfaceOp: 'append' })
      } catch (error: unknown) {
        // A rejected notice must not take the Host down; the audit line keeps it visible.
        this.audit({ kind: 'delegation/notice-failed', turn: pending.turn, step: pending.step, reason: messageOf(error) })
      }
    })
  }

  /** Queue a notice, writing it immediately only when its step is already open. */
  private queueNotice(session: Session, pending: {
    readonly turn: number
    readonly step: number
    readonly agent: Agent
    readonly message: ReturnType<typeof createDeveloperMessage>
  }): void {
    this.pendingNotices.set(session, pending)
    this.deliverNotice(session)
  }

  /** Write a notice whose step just opened. */
  private flushNotice(session: Session): void {
    this.deliverNotice(session)
  }

  /**
   * List the candidates this step may hand off to.
   * @param session - parent Session whose origin and budget gate delegation.
   * @param signals - the claimed step's tool batches and latest assistant text.
   * @returns the eligible options; empty when the step may not delegate.
   */
  available(session: Session, signals: SessionSignals): DelegationOption[] {
    if (signals.batches.filter(batch => batch.outcomes.length > 0).length < this.config.offerAfterToolBatches) return []
    if (parseWorkIntent(signals.lastAssistant) === undefined) return []
    return this.availableFor(session)
  }

  /**
   * List the candidates a still-open delegation budget allows, without judging
   * whether the parent has declared an intent: the explicit request tool supplies
   * the declaration itself.
   * @param session - parent Session whose origin and budget gate delegation.
   * @returns the eligible options; empty when the session may not delegate.
   */
  availableFor(session: Session): DelegationOption[] {
    if (session.header.origin === 'subagent' || (this.budgets.get(session) ?? 0) >= this.config.maxPerTask) return []
    return this.config.candidates.map(candidate => ({ optionKey: delegationOptionKey(candidate.id), candidate }))
  }

  /**
   * Report how many segments this task run already delegated.
   * @param session - parent Session holding the budget.
   * @returns the used count and its per-task limit, `Infinity` when the configuration sets no cap.
   */
  used(session: Session): { readonly used: number; readonly max: number } {
    return { used: this.budgets.get(session) ?? 0, max: this.config.maxPerTask }
  }

  /**
   * Report the executor usage this task run already spent across all segments.
   * @param session - parent Session holding the ledger.
   * @returns accumulated requests and tokens, and the configured task-run limits.
   */
  taskUsage(session: Session): {
    readonly requests: number
    readonly tokens: number
    readonly maxRequests: number
    readonly maxTokens: number
  } {
    const ledger = this.ledgerOf(session)
    return {
      requests: ledger.requests,
      tokens: ledger.tokens,
      maxRequests: this.config.budget.maxRequestsPerTask,
      maxTokens: this.config.budget.maxTokensPerTask,
    }
  }

  /** Read this task run's shared executor ledger, starting an empty one on first use. */
  private ledgerOf(session: Session): SegmentLedger {
    let ledger = this.ledgers.get(session)
    if (ledger === undefined) {
      ledger = { requests: 0, tokens: 0 }
      this.ledgers.set(session, ledger)
    }
    return ledger
  }

  /**
   * Report a suggestion without starting a child.
   * @param option - candidate the Decision suggested.
   * @returns the shadow outcome carrying that candidate's identity.
   */
  shadow(option: DelegationOption): DecisionDelegationOutcome {
    return {
      status: 'shadow', candidateId: option.candidate.id,
      provider: option.candidate.provider, model: option.candidate.model,
    }
  }

  /**
   * Suspend the parent step until the selected segment has been executed and settled.
   *
   * A loop offer keeps its original rule: only a passing acceptance keeps the
   * change. An explicit segment settles the workspace state it actually left:
   * verified and partial_unverified changes stay on disk for the parent to read
   * and judge, while an unsafe or unknown state is archived and rolled back.
   * @param agent - parent Agent whose step is suspended.
   * @param option - the selected candidate.
   * @param decisionId - native Decision id recorded in the audit line.
   * @param turn - parent turn the segment belongs to.
   * @param step - parent step the segment belongs to.
   * @param signal - cancels the wait and disposes the child.
   * @param intentClarity - the Decision's classification of the declared intent.
   * @param intentText - assistant text that declared the work intent.
   * @param changedFiles - paths already changed before this segment started.
   * @param deliver - whether the outcome is queued as a notice or returned inline.
   * @param explicit - full package when the parent used the explicit segment tool.
   * @returns the outcome the parent records for this step.
   */
  async spawn(
    agent: Agent,
    option: DelegationOption,
    decisionId: string,
    turn: number,
    step: number,
    signal: AbortSignal,
    intentClarity: DecisionIntentClarity | undefined,
    intentText: string,
    changedFiles: readonly string[],
    deliver: 'notice' | 'inline',
    explicit: ExplicitSegment,
  ): Promise<DecisionDelegationOutcome & {
    readonly notice?: string
    readonly settlement: DecisionSegmentSettlement
    readonly files: readonly string[]
  }>
  async spawn(
    agent: Agent,
    option: DelegationOption,
    decisionId: string,
    turn: number,
    step: number,
    signal: AbortSignal,
    intentClarity?: DecisionIntentClarity,
    intentText?: string,
    changedFiles?: readonly string[],
    deliver?: 'notice' | 'inline',
  ): Promise<DecisionDelegationOutcome & { readonly notice?: string }>
  async spawn(
    agent: Agent,
    option: DelegationOption,
    decisionId: string,
    turn: number,
    step: number,
    signal: AbortSignal,
    intentClarity?: DecisionIntentClarity,
    intentText = '',
    changedFiles: readonly string[] = [],
    deliver: 'notice' | 'inline' = 'notice',
    explicit?: ExplicitSegment,
  ): Promise<DecisionDelegationOutcome & {
    readonly notice?: string
    readonly settlement?: DecisionSegmentSettlement
    readonly files?: readonly string[]
  }> {
    const session = agent.session
    const intent = explicit === undefined ? parseWorkIntent(intentText) : explicitIntent(explicit.request)
    if (intent === undefined) return this.blocked(option, 'work_intent_or_acceptance_missing')
    if ((this.budgets.get(session) ?? 0) >= this.config.maxPerTask) return this.blocked(option, 'delegation_budget_exhausted')
    const runtime = this.subagents()
    if (runtime === undefined) return this.blocked(option, 'subagent_runtime_unavailable')

    const cwd = resolve(session.header.cwd ?? process.cwd())
    const before = snapshot(cwd)
    const childController = new AbortController()
    const started = performance.now()
    const runId = randomUUID()
    const brief = explicit === undefined
      ? buildBrief(intent, cwd, changedFiles)
      : buildPackageBrief(explicit, cwd, changedFiles)
    this.budgets.set(session, (this.budgets.get(session) ?? 0) + 1)
    let activation: Awaited<ReturnType<SubagentRuntimePort['startActivation']>>
    try {
      activation = await runtime.startActivation({
        provider: this.config.provider,
        label: 'decision-work-segment',
        prompt: [{ type: 'text', text: brief }],
        parent: agent,
        signal: childController.signal,
        agentOptions: selectionOf(option.candidate),
        cwd,
        maxDepth: 1,
        delivery: 'caller',
        privateFromParent: true,
      })
    } catch (error: unknown) {
      this.budgets.set(session, Math.max(0, (this.budgets.get(session) ?? 1) - 1))
      this.audit({ kind: 'delegation/blocked', decisionId, turn, step, candidateId: option.candidate.id, reason: messageOf(error) })
      return this.blocked(option, 'delegation_start_failed')
    }

    this.audit({ kind: 'delegation/start', decisionId, turn, step, candidateId: option.candidate.id, runId, ...intentClarity === undefined ? {} : { intentClarity }, ...explicit === undefined ? {} : { segmentOrigin: explicit.origin ?? 'tool' } })
    let stop: SegmentStop | undefined
    let childSessionId: string | undefined
    let childEvents: readonly SessionEvent[] = []
    let disposed = false
    const disposeOnce = async (): Promise<string | undefined> => {
      if (disposed) return undefined
      disposed = true
      try {
        await activation.dispose()
        return undefined
      } catch (error: unknown) {
        return messageOf(error)
      }
    }
    if (explicit !== undefined) {
      const child = this.childAgent(activation.childId)
      if (child !== undefined) {
        childSessionId = String(child.session.id)
        const events: SessionEvent[] = []
        childEvents = events
        const monitor = new SegmentRunMonitor(explicit.budget, this.ledgerOf(session))
        const stopChild = (reason: SegmentStop): void => {
          if (stop !== undefined) return
          stop = reason
          void disposeOnce()
        }
        this.segmentRuns.set(childSessionId, { monitor, stop: stopChild, events })
        this.audit({ kind: 'delegation/observed', decisionId, runId, childSessionId })
      }
    }

    let timeout: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const interrupt = new Promise<'timeout' | 'cancelled'>((resolveInterrupt) => {
      timeout = setTimeout(() => resolveInterrupt('timeout'), this.config.timeoutMs)
      onAbort = () => resolveInterrupt('cancelled')
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) resolveInterrupt('cancelled')
    })
    let result: Awaited<typeof activation.result> | undefined
    let failure: string | undefined
    try {
      const settled = await Promise.race([
        activation.result.then(value => ({ kind: 'result' as const, value }), error => ({ kind: 'error' as const, error })),
        interrupt.then(reason => ({ kind: reason })),
      ])
      if (settled.kind === 'result') result = settled.value
      else if (settled.kind === 'error') failure = messageOf(settled.error)
      else failure = settled.kind === 'timeout' ? '小模型执行超时' : '父请求已取消'
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }

    if (failure !== undefined || result?.stopReason !== 'completed') {
      const disposeError = await disposeOnce()
      if (disposeError !== undefined) failure = `${failure ?? result?.stopReason}: ${disposeError}`
    }
    if (stop !== undefined && failure === undefined) failure = stop
    if (childSessionId !== undefined) this.segmentRuns.delete(childSessionId)

    const after = snapshot(cwd)
    const changes = changedSet(before, after)
    const elapsedMs = Math.max(0, Math.round(performance.now() - started))
    if (explicit !== undefined) {
      const settlement = await this.settleExplicit({
        explicit,
        cwd,
        before,
        changes,
        ...result === undefined ? {} : { result },
        ...failure === undefined ? {} : { failure },
        ...stop === undefined ? {} : { stop },
        events: childEvents,
        ...childSessionId === undefined ? {} : { childSessionId },
        elapsedMs,
        runId,
      })
      const message = settlementMessage(settlement)
      this.audit({
        ...settlement,
        kind: `delegation/${settlement.kind}`, decisionId, turn, step,
        candidateId: option.candidate.id, runId, waitMs: elapsedMs,
      })
      if (deliver === 'notice' && !this.disposedAgents.has(agent)) {
        this.queueNotice(session, {
          turn,
          step,
          agent,
          message: createDeveloperMessage({ source: { kind: 'decision-delegation' }, content: [{ type: 'text', text: message }] }),
        })
      }
      return {
        status: 'completed', candidateId: option.candidate.id,
        provider: option.candidate.provider, model: option.candidate.model, waitMs: elapsedMs,
        files: settlement.files,
        settlement,
        ...settlement.kind === 'verified' ? {} : { reason: settlement.kind },
        ...deliver === 'inline' ? { notice: message } : {},
      }
    }

    let acceptanceOutput = failure ?? result?.diagnostic ?? `子 Agent 结束状态：${result?.stopReason ?? 'unknown'}`
    let passed = false
    if (failure === undefined && result?.stopReason === 'completed') {
      const acceptance = await runAcceptance(intent.acceptance, cwd, this.config.acceptanceTimeoutMs)
      passed = acceptance.passed
      acceptanceOutput = acceptance.output
    }
    if (!passed) rollback(cwd, before, changes)

    const files = changes.map(change => change.path)
    const message = passed
      ? completionMessage(intent.acceptance, changes, result?.output ?? [])
      : failureMessage(intent.acceptance, changes, acceptanceOutput)
    if (deliver === 'notice' && !this.disposedAgents.has(agent)) {
      this.queueNotice(session, {
        turn,
        step,
        agent,
        message: createDeveloperMessage({ source: { kind: 'decision-delegation' }, content: [{ type: 'text', text: message }] }),
      })
    }
    this.audit({ kind: passed ? 'delegation/completed' : 'delegation/failed', decisionId, turn, step, candidateId: option.candidate.id, runId, waitMs: elapsedMs, files, acceptance: passed })
    return {
      status: 'completed', candidateId: option.candidate.id,
      provider: option.candidate.provider, model: option.candidate.model, waitMs: elapsedMs,
      ...passed ? {} : { reason: 'delegated_segment_failed' },
      ...deliver === 'inline' ? { notice: message } : {},
    }
  }

  /** Resolve the child Agent the subagent runtime published under this id. */
  private childAgent(childId: string): Agent | undefined {
    const registry = this.ctx.get('agents')
    return registry?.get(brandString<SessionId>(childId))
  }

  /**
   * Classify and preserve what one explicit segment left on disk.
   *
   * The snapshot and the child Session are the host's evidence; the executor's
   * own report never decides file changes or verification. The stop reason, the
   * changed files, the delivered answer, and the acceptance result are recorded
   * as separate facts: a completed read-only run is a delivery, not "no
   * progress". Scoped changes stay when they are known, even if the acceptance
   * failed, because the parent can still read and repair them. Out-of-scope
   * changes or an unsettled tool call are unsafe.
   */
  private async settleExplicit(args: {
    readonly explicit: ExplicitSegment
    readonly cwd: string
    readonly before: FileSnapshot
    readonly changes: readonly FileChange[]
    readonly result?: { readonly output: readonly ContentBlock[]; readonly stopReason: string; readonly diagnostic?: string } | undefined
    readonly failure?: string | undefined
    readonly stop?: SegmentStop | undefined
    readonly events: readonly SessionEvent[]
    readonly childSessionId?: string | undefined
    readonly elapsedMs: number
    readonly runId: string
  }): Promise<DecisionSegmentSettlement> {
    const { explicit, cwd, before, changes, result, failure, stop, events, childSessionId, elapsedMs, runId } = args
    const files = changes.map(change => change.path)
    const outOfScope = files.filter(path => !withinScope(path, explicit.scopePrefixes))
    const unsettled = hasUnsettledToolCall(events)
    const command = explicit.request.acceptance.trim()
    const delivery = deliveryOf(events, result?.output ?? [])
    const stopFacts = segmentStopOf({ failure, stop, result })
    let acceptance: DecisionSegmentSettlement['acceptance'] = {
      command,
      ran: false,
      passed: false,
      output: command === ''
        ? '未声明验证命令（只核对改动范围与工具结算）'
        : changes.length === 0
          ? '未执行（没有文件改动；只读交付不需要验证命令）'
          : '未执行（现场不安全）',
    }
    if (command !== '' && changes.length > 0 && !unsettled && outOfScope.length === 0) {
      const outcome = await runAcceptance(command, cwd, this.config.acceptanceTimeoutMs)
      acceptance = { command, ran: true, passed: outcome.passed, output: outcome.output }
    }
    const kind = classifySegment({
      changedFiles: changes.length,
      outOfScope: outOfScope.length,
      unsettledToolCall: unsettled,
      acceptanceRan: acceptance.ran,
      acceptancePassed: acceptance.passed,
      stopClass: stopFacts.class,
      delivered: delivery.toolCalls > 0 || delivery.answer !== '',
    })
    if (kind === 'unsafe_or_unknown') rollback(cwd, before, changes)
    const failureType = failureTypeOf({ failure, stop, result })
    const artifact = explicit.artifactDir === undefined
      ? undefined
      : writeSegmentArtifact({
        artifactDir: explicit.artifactDir,
        runId,
        request: explicit.request,
        before,
        changes,
        events,
        delivery,
        record: {
          kind,
          stop: stopFacts,
          files,
          outOfScope,
          unsettledToolCall: unsettled,
          acceptance,
          delivery,
          failureType: failureType ?? null,
          hostFailure: failure ?? null,
          childSessionId: childSessionId ?? null,
          requests: this.requestsOf(events),
          tokens: this.tokensOf(events),
          elapsedMs,
        },
      })
    return {
      kind,
      stop: stopFacts,
      files,
      delivery,
      acceptance,
      ...failureType === undefined ? {} : { failureType },
      ...childSessionId === undefined ? {} : { childSessionId },
      ...artifact === undefined ? {} : {
        artifactDir: artifact.dir,
        ...artifact.patchSha256 === undefined ? {} : { patchSha256: artifact.patchSha256 },
      },
      requests: this.requestsOf(events),
      tokens: this.tokensOf(events),
      unknownUsageRequests: this.unknownUsageOf(events),
      durationMs: elapsedMs,
      rolledBack: kind === 'unsafe_or_unknown',
    }
  }

  private requestsOf(events: readonly SessionEvent[]): number {
    return events.filter(event => event.type === 'assistant/message').length
  }

  private tokensOf(events: readonly SessionEvent[]): number {
    let total = 0
    for (const event of events) {
      if (event.type !== 'assistant/message' || event.data.usage === undefined) continue
      const usage = event.data.usage
      total += usage.totalTokens ?? usage.inputTokens + usage.outputTokens
        + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    }
    return total
  }

  private unknownUsageOf(events: readonly SessionEvent[]): number {
    return events.filter(event => event.type === 'assistant/message' && event.data.usage === undefined).length
  }

  private blocked(option: DelegationOption, reason: string): DecisionDelegationOutcome {
    return { status: 'blocked', candidateId: option.candidate.id, provider: option.candidate.provider, model: option.candidate.model, reason }
  }

  private subagents(): SubagentRuntimePort | undefined {
    const value: unknown = this.ctx.get('subagents')
    if (value === null || typeof value !== 'object') return undefined
    return typeof (value as Record<string, unknown>)['startActivation'] === 'function' ? value as SubagentRuntimePort : undefined
  }

  private audit(record: Record<string, unknown>): void {
    if (this.config.auditPath === undefined) return
    try { appendFileSync(this.config.auditPath, `${JSON.stringify({ time: Date.now(), ...record })}\n`) } catch { /* Audit does not change execution. */ }
  }
}

/** A declared work-intent line, in the prompt's English form or its common localized rendering. */
const WORK_INTENT_PREFIX = /^\s*(?:work intent|工作意图)\s*[:：]/iu

/**
 * The acceptance field of that line. Both spellings are accepted because a
 * parent answering in another language renders the field labels, and a segment
 * the host cannot verify must never be delegated.
 */
const ACCEPTANCE_FIELD = /(?:^|[;；])\s*(?:acceptance|验收)\s*[:：]?\s*([^;；]+?)\s*$/iu

/** Acceptance values that declare no runnable command. */
const NO_ACCEPTANCE = /^(?:unknown|未知)$/iu

export function parseWorkIntent(text: string): WorkIntent | undefined {
  if (!text.trim()) return undefined
  const line = text.split(/\r?\n/).find(value => WORK_INTENT_PREFIX.test(value))
  if (line === undefined) return undefined
  const acceptance = (ACCEPTANCE_FIELD.exec(line)?.[1] ?? '')
    // The sentence's own terminator is not part of the command line.
    .replace(/[。．]+$/u, '')
    .trim()
  if (acceptance === '' || NO_ACCEPTANCE.test(acceptance)) return undefined
  return { text: line.trim(), acceptance }
}

function buildBrief(intent: WorkIntent, cwd: string, changedFiles: readonly string[]): string {
  return [
    'Complete exactly the declared work-intent segment below. You are running as a private one-shot worker; the parent is suspended and will resume after host verification.',
    '',
    intent.text,
    '',
    `Repository path: ${cwd}`,
    `Already changed files: ${changedFiles.length === 0 ? '(none reported)' : changedFiles.join(', ')}`,
    `Acceptance command: ${intent.acceptance}`,
    'Work directly in this repository path. Do not use parent history or contact other agents. Do not modify files unrelated to this intent. Do not use the network: no curl, wget, pip download, and no fetching upstream patches, tests, or issues; solve the segment from this repository only. Report each changed path with a concise 1-2 line summary, then report the acceptance command and its result.',
  ].join('\n')
}

/** Compose the work-intent form the loop offer parses from the explicit package. */
function explicitIntent(request: DecisionSegmentRequest): WorkIntent {
  return { text: renderRequest(request), acceptance: request.acceptance.trim() }
}

/** Render one package as a single line, in the same field order the loop prompt uses. */
function renderRequest(request: DecisionSegmentRequest): string {
  return `Work intent: goal ${request.goal.trim()}; scope ${request.scope.trim()}; `
    + `facts ${request.facts.trim()}; direction ${request.direction.trim()}; `
    + `stop ${request.stopIf.trim()}; acceptance ${request.acceptance.trim()}`
}

/**
 * Reduce one child Session event to the fact the budget monitor needs.
 * @param event - committed child event.
 * @returns the observation, or undefined for events the monitor ignores.
 */
export function segmentObservationOf(event: SessionEvent): SegmentObservation | undefined {
  if (event.type === 'assistant/message') {
    return { kind: 'response', ...event.data.usage === undefined ? {} : { usage: event.data.usage } }
  }
  if (event.type === 'tool/call') {
    return {
      kind: 'tool-call',
      name: event.data.name,
      argumentDigest: createHash('sha256').update(JSON.stringify(event.data.arguments)).digest('hex'),
    }
  }
  return undefined
}

/**
 * Bound one executor answer deterministically, keeping its head and tail and
 * stating how many characters it omits. Nothing is summarized or rewritten.
 * @param text - complete final answer.
 * @returns the bounded answer and whether it was shortened.
 */
export function boundAnswer(text: string): { readonly answer: string; readonly truncated: boolean } {
  if (text.length <= ANSWER_MAX_CHARS) return { answer: text, truncated: false }
  const marker = (shown: number): string => `…[truncated: ${String(shown)} of ${String(text.length)} chars]…`
  const keep = ANSWER_MAX_CHARS - marker(text.length).length
  const headLength = Math.ceil(keep * 0.6)
  const tailLength = keep - headLength
  return {
    answer: `${text.slice(0, headLength)}${marker(headLength + tailLength)}${text.slice(text.length - tailLength)}`,
    truncated: true,
  }
}

/**
 * Summarize the executor's settled tool calls from its child Session.
 *
 * The activation result is the final answer. When the host stopped the child
 * before it could produce one, its last assistant text is still delivered as a
 * bounded partial result instead of losing everything it found.
 * @param events - child Session events recorded while the segment ran.
 * @param output - activation result content.
 * @returns the most recent settled calls, the total count, and the delivered text.
 */
export function deliveryOf(
  events: readonly SessionEvent[],
  output: readonly ContentBlock[],
): DecisionSegmentDelivery {
  const settled = new Map<string, DecisionSegmentToolFact>()
  let toolCalls = 0
  for (const event of events) {
    if (event.type === 'tool/call') toolCalls += 1
    else if (event.type === 'tool/result') {
      const name = settledName(events, String(event.data.message.toolCallId)) ?? 'unknown'
      settled.set(String(event.data.message.toolCallId), {
        name,
        status: event.data.message.isError === true ? 'failed' : 'completed',
      })
    }
  }
  const final = extractTextContent(output).trim()
  const fallback = final === '' ? lastAssistantText(events) : ''
  const source = final !== '' ? 'final' : fallback !== '' ? 'last-message' : 'none'
  const bounded = boundAnswer(final !== '' ? final : fallback)
  return {
    answer: bounded.answer,
    answerTruncated: bounded.truncated,
    answerSource: source,
    tools: [...settled.values()].slice(-DELIVERY_TOOL_LIMIT),
    toolCalls,
  }
}

/** Read the newest assistant text a child Session recorded, or an empty string. */
function lastAssistantText(events: readonly SessionEvent[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const text = extractTextContent(event.data.message.content).trim()
    if (text !== '') return text
  }
  return ''
}

/** Resolve one settled result's tool name from the child's own call event. */
function settledName(events: readonly SessionEvent[], callId: string): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'tool/call' && String(event.data.callId) === callId) return event.data.name
  }
  return undefined
}

/**
 * Record why the executor stopped as an objective class plus the exact runtime
 * or host reason. The class never depends on changed files or a self-report.
 * @param args - host failure text, monitor stop, and the runtime's terminal result.
 * @returns the stop facts the settlement and audit carry.
 */
export function segmentStopOf(args: {
  readonly failure?: string | undefined
  readonly stop?: SegmentStop | undefined
  readonly result?: { readonly stopReason: string } | undefined
}): DecisionSegmentStop {
  if (args.stop !== undefined) {
    const budget = args.stop === 'request_budget' || args.stop === 'token_budget'
    return { class: budget ? 'budget' : args.stop === 'host_timeout' ? 'timeout' : 'error', reason: args.stop }
  }
  if (args.failure !== undefined) {
    const reason = args.failure === '小模型执行超时'
      ? 'host_timeout'
      : args.failure === '父请求已取消' ? 'cancelled' : 'host_error'
    return {
      class: reason === 'host_timeout' ? 'timeout' : reason === 'cancelled' ? 'cancelled' : 'error',
      reason,
    }
  }
  const reason = args.result?.stopReason ?? 'unknown'
  if (reason === 'completed') return { class: 'completed', reason }
  if (reason === 'max-tokens') return { class: 'budget', reason }
  if (reason === 'aborted' || reason === 'cancelled') return { class: 'cancelled', reason }
  return { class: 'error', reason: `executor_${reason}` }
}

/**
 * Classify one explicit segment from host-observed facts.
 *
 * File changes and the stop reason are independent: a completed read-only run is
 * `read_only_completed` even though no file changed, while an interrupted run
 * with no files is `no_change`. A scoped, settled change is worth returning even
 * when the check failed: the parent can read and repair it. Only an out-of-scope
 * change or a run whose tool call never settled is unsafe.
 * @param facts - changed count, out-of-scope count, tool-call settlement, acceptance, stop class, delivery.
 * @returns the settlement kind the parent is told.
 */
export function classifySegment(facts: {
  readonly changedFiles: number
  readonly outOfScope: number
  readonly unsettledToolCall: boolean
  readonly acceptanceRan: boolean
  readonly acceptancePassed: boolean
  readonly stopClass: DecisionSegmentStopClass
  readonly delivered: boolean
}): DecisionSegmentSettlementKind {
  if (facts.unsettledToolCall || facts.outOfScope > 0) return 'unsafe_or_unknown'
  if (facts.changedFiles === 0) {
    return facts.stopClass === 'completed' && facts.delivered ? 'read_only_completed' : 'no_change'
  }
  return facts.stopClass === 'completed' && facts.acceptanceRan && facts.acceptancePassed
    ? 'verified'
    : 'partial_unverified'
}

/**
 * Read the declared scope as repository-relative path prefixes.
 *
 * Scope is the host's only evidence for telling a scoped change from an
 * out-of-scope one, so a scope that names no path is rejected before any call.
 * @param scope - model-supplied, comma-separated files or directories.
 * @returns normalized prefixes; empty when none names a usable path.
 */
export function parseScopePaths(scope: string): readonly string[] {
  const prefixes: string[] = []
  for (const raw of scope.split(/[,;，；\s]+/u)) {
    const token = raw.trim()
      .replace(/^[`'"(]+/u, '')
      .replace(/[`'")]+$/u, '')
      .replace(/^\.\//u, '')
      .replace(/\\/gu, '/')
      .replace(/\/+$/u, '')
    if (token === '' || token === '.' || token.startsWith('/') || token.split('/').includes('..')) continue
    if (!/^[\w.@-]+(?:\/[\w.@-]+)*$/u.test(token)) continue
    // A bare prose word carries neither a separator nor a file extension; the
    // package prompt asks for repository paths, so anything else is not a path.
    if (!token.includes('/') && !/\.[A-Za-z0-9]{1,8}$/u.test(token)) continue
    if (!prefixes.includes(token)) prefixes.push(token)
  }
  return prefixes
}

/** The brief one explicit segment executor receives. */
function buildPackageBrief(explicit: ExplicitSegment, cwd: string, changedFiles: readonly string[]): string {
  const request = explicit.request
  return [
    'Complete exactly the work segment below. You are a private one-shot worker: the parent is suspended, and the host will settle whatever your run leaves on disk and hand it back to the parent.',
    '',
    `Goal: ${request.goal.trim()}`,
    `Allowed paths: ${request.scope.trim()}`,
    `Located facts and entry points: ${request.facts.trim()}`,
    `Implementation direction and invariants: ${request.direction.trim()}`,
    `Public check: ${request.acceptance.trim() === ''
      ? 'none declared by the host; only the allowed paths and the tool settlement can be checked'
      : request.acceptance.trim()}`,
    `Stop and return if: ${request.stopIf.trim()}`,
    '',
    `Repository path: ${cwd}`,
    `Already changed files: ${changedFiles.length === 0 ? '(none reported)' : changedFiles.join(', ')}`,
    'Work directly in this repository path. Change only files under the allowed paths. Preserve the stated invariants. Do not use the network: no curl, wget, pip download, and no fetching upstream patches, tests, issues, or reference solutions. Do not ask the parent anything; it cannot answer while you run. Do not message other agents: your final answer is the only result the host delivers.',
    'Your run may stop before the segment is complete. A partial, safely scoped change is still useful, so finish the file you are editing instead of starting new files you cannot finish.',
    'Your final answer is delivered to the parent verbatim. Report: what you completed, each changed path with a one-line summary, the checks you ran and their results, what remains undone, and anything you are uncertain about. Do not paste whole files.',
  ].join('\n')
}

/**
 * Scope prefix that declares the whole repository as the allowed scope. The host
 * uses it when the pending batch names no path: the work is still executable and
 * every repository path is in scope, so no narrower scope is invented.
 */
export const REPOSITORY_SCOPE = '.'

/** Whether one repository-relative path stays inside a declared scope prefix. */
function withinScope(path: string, prefixes: readonly string[]): boolean {
  const normalized = path.replace(/\\/gu, '/')
  return prefixes.some((prefix) => {
    const clean = prefix.replace(/\\/gu, '/').replace(/\/+$/u, '')
    if (clean === REPOSITORY_SCOPE) return !normalized.startsWith('../') && !normalized.startsWith('/')
    return clean !== '' && (normalized === clean || normalized.startsWith(`${clean}/`))
  })
}

/** Whether the child Session still has a tool call with no recorded result. */
function hasUnsettledToolCall(events: readonly SessionEvent[]): boolean {
  const calls = new Set<string>()
  const results = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call') calls.add(String(event.data.callId))
    else if (event.type === 'tool/result') results.add(String(event.data.message.toolCallId))
  }
  for (const call of calls) if (!results.has(call)) return true
  return false
}

/** Host-classified failure label; the executor's own wording is not authoritative. */
function failureTypeOf(args: {
  readonly failure?: string | undefined
  readonly stop?: SegmentStop | undefined
  readonly result?: { readonly stopReason: string; readonly diagnostic?: string } | undefined
}): string | undefined {
  if (args.stop !== undefined) return args.stop
  if (args.failure !== undefined) return args.failure === '小模型执行超时' ? 'host_timeout' : 'host_failure'
  if (args.result !== undefined && args.result.stopReason !== 'completed') {
    const diagnostic = (args.result.diagnostic ?? '').toLowerCase()
    if (/malformed|truncat|invalid json|unexpected end/u.test(diagnostic)) return 'MALFORMED_RESPONSE'
    return `executor_${args.result.stopReason}`
  }
  return undefined
}

/** Render the executor's stop as one factual line. */
function stopLine(stop: DecisionSegmentStop): string {
  return `停止：${stop.reason}（${stop.class === 'completed' ? '自身完成' : stop.class === 'budget' ? '预算上限'
    : stop.class === 'timeout' ? '超时' : stop.class === 'cancelled' ? '父请求取消' : '错误'}）`
}

/** Render the settled tool calls as bounded evidence. */
function toolLine(delivery: DecisionSegmentDelivery): string {
  if (delivery.toolCalls === 0) return '工具操作：无（子模型没有调用工具）'
  const counts = new Map<string, number>()
  for (const tool of delivery.tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  const names = [...counts.entries()].map(([name, count]) => `${name}×${String(count)}`).join('、')
  const failed = delivery.tools.filter(tool => tool.status === 'failed').length
  return `工具操作：${names}${delivery.toolCalls > delivery.tools.length
    ? `（共 ${String(delivery.toolCalls)} 次，仅列出最近 ${String(delivery.tools.length)} 个）` : ''}`
    + `${failed === 0 ? '' : `；失败 ${String(failed)} 个`}`
}

/** Render the executor's final answer as the delivered content. */
function answerBlock(delivery: DecisionSegmentDelivery): string[] {
  if (delivery.answer === '') return ['小模型交付文本：<空>']
  const label = delivery.answerSource === 'final'
    ? `小模型最终答复（原文${delivery.answerTruncated ? '，已确定性截断并标记' : ''}）`
    : `小模型停止前的最后一条助手文本（未形成最终答复${delivery.answerTruncated ? '，已确定性截断并标记' : ''}）`
  return [label + '：', delivery.answer]
}

/**
 * Model-facing settlement report; host observation and executor self-report
 * stay separate. The report always carries the stop reason, the delivered final
 * answer, the settled tool operations, the file and acceptance facts, and what
 * the parent needs to resume. A completed read-only run is reported as delivered
 * work, never as "no progress".
 */
function settlementMessage(settlement: DecisionSegmentSettlement): string {
  const files = settlement.files.join(', ') || '<无>'
  const acceptance = settlement.acceptance.command === ''
    ? `验证：${settlement.acceptance.output}`
    : settlement.acceptance.ran
      ? `检查：${settlement.acceptance.command} → ${settlement.acceptance.passed ? '通过' : '未通过'}${settlement.acceptance.output === '' ? '' : `（${settlement.acceptance.output.slice(-400)}）`}`
      : `检查：${settlement.acceptance.command} → ${settlement.acceptance.output}`
  const artifact = settlement.artifactDir === undefined
    ? ''
    : `\n产物：${settlement.artifactDir}（patch.diff、SHA256SUMS、settlement.json、child-events.jsonl、answer.txt）`
  const facts = [
    stopLine(settlement.stop),
    toolLine(settlement.delivery),
    acceptance,
    ...answerBlock(settlement.delivery),
  ]
  switch (settlement.kind) {
    case 'verified':
      return [
        '委派结算：verified（有文件改动，公开检查通过，改动已保留）。',
        `改动文件：${files}`,
        ...facts,
        '这段工作不要重复。你之前读过的这些文件已过期，编辑前重新读取。',
      ].join('\n') + artifact
    case 'partial_unverified':
      return [
        '委派结算：partial_unverified（有文件改动，改动已保留；未完成或未通过验证）。',
        `改动文件：${files}`,
        ...facts,
        '先读取上述文件的实际 diff，再决定保留、修复还是撤销。不要假设这段已完成，也不要重复已经存在的改动。',
      ].join('\n') + artifact
    case 'read_only_completed':
      return [
        '委派结算：read_only_completed（只读工作已完成，没有文件改动；没有文件改动不等于没有进展）。',
        ...facts,
        '这段调查和结论已经交给你；不要从头重复。需要核对时，只复查与结论直接相关的关键点。',
      ].join('\n') + artifact
    case 'no_change':
      return [
        '委派结算：no_change（子模型没有留下文件改动，也没有完成交付）。',
        ...facts,
        '已经完成的调查和工具结果在答复里；从它停下的地方继续，不要重做已完成的调查。',
      ].join('\n') + artifact
    case 'unsafe_or_unknown':
      return [
        '委派结算：unsafe_or_unknown（存在越界修改或未结算的工具调用，宿主已回滚到段起点）。',
        `被回滚的文件：${files}`,
        ...facts,
        '不要信任这段现场；现在由你自己完成这段工作。',
      ].join('\n') + artifact
  }
}

/** One artifact tree that keeps the segment patch, hashes, and both evidence planes. */
function writeSegmentArtifact(args: {
  readonly artifactDir: string
  readonly runId: string
  readonly request: DecisionSegmentRequest
  readonly before: FileSnapshot
  readonly changes: readonly FileChange[]
  readonly events: readonly SessionEvent[]
  readonly delivery: DecisionSegmentDelivery
  readonly record: Readonly<Record<string, unknown>>
}): { readonly dir: string; readonly patchSha256?: string } {
  const dir = join(args.artifactDir, args.runId)
  try {
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(dir, 'before'), { recursive: true })
    mkdirSync(join(dir, 'after'), { recursive: true })
    writeFileSync(join(dir, 'request.json'), `${JSON.stringify(args.request, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'answer.txt'), `${args.delivery.answer}\n`, 'utf8')
    for (const change of args.changes) {
      const previous = args.before.get(change.path)
      if (previous !== undefined) writeTreeFile(dir, 'before', change.path, previous.content)
      if (change.after !== undefined) writeTreeFile(dir, 'after', change.path, change.after.content)
    }
    const sha256: string[] = []
    if (args.changes.length > 0) {
      const patch = buildNoIndexPatch(dir)
      const patchPath = join(dir, 'patch.diff')
      writeFileSync(patchPath, patch)
      sha256.push(`${createHash('sha256').update(patch).digest('hex')}  patch.diff`)
    }
    writeFileSync(join(dir, 'child-events.jsonl'), args.events.map(event => JSON.stringify(event)).join('\n'), 'utf8')
    writeFileSync(join(dir, 'settlement.json'), `${JSON.stringify(args.record, null, 2)}\n`, 'utf8')
    for (const name of ['request.json', 'answer.txt', 'child-events.jsonl', 'settlement.json']) {
      sha256.push(`${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}  ${name}`)
    }
    writeFileSync(join(dir, 'SHA256SUMS'), `${sha256.join('\n')}\n`, 'utf8')
    const patchSha256 = args.changes.length === 0 ? undefined : sha256[0]?.split('  ')[0]
    return {
      dir,
      ...patchSha256 === undefined ? {} : { patchSha256 },
    }
  } catch {
    // An artifact failure must not change the settlement the parent sees.
    return { dir }
  }
}

/** Write one snapshot file under `<dir>/<tree>/<path>`, refusing traversal. */
function writeTreeFile(dir: string, tree: 'before' | 'after', path: string, content: Buffer): void {
  const target = join(dir, tree, ...path.split('/'))
  const rel = relative(join(dir, tree), target)
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.split(sep).includes('..')) return
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
}

/**
 * Render the changed files as one `git apply`-compatible patch.
 *
 * The before/after trees already hold exactly the changed paths, so
 * `git diff --no-index` produces a patch relative to the segment start without
 * touching the workspace index. Exit code 1 only means "differences found".
 */
function buildNoIndexPatch(dir: string): string {
  const proc = spawnSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
    'diff', '--no-index', '--binary', '--no-color', 'before', 'after',
  ], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })
  const text = proc.stdout.toString('utf8')
  return text
    .replace(/a\/before\//gu, 'a/')
    .replace(/b\/after\//gu, 'b/')
    .replace(/a\/after\//gu, 'a/')
    .replace(/b\/before\//gu, 'b/')
}

function selectionOf(candidate: DecisionCandidateConfig): ModelSelection {
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...candidate.effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(candidate.effort) },
  }
}

function snapshot(root: string, prefix = ''): Map<string, FileState> {
  const files = new Map<string, FileState>()
  if (!existsSync(root)) return files
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue
    if (entry.isFile() && IGNORED_SUFFIXES.some(suffix => entry.name.endsWith(suffix))) continue
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const fullPath = join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [childPath, state] of snapshot(fullPath, path)) files.set(childPath, state)
    } else if (entry.isFile()) {
      const content = readFileSync(fullPath)
      files.set(path, { content, hash: createHash('sha256').update(content).digest('hex') })
    }
  }
  return files
}

interface FileChange {
  path: string
  before: FileState | undefined
  after: FileState | undefined
}

function changedSet(before: FileSnapshot, after: FileSnapshot): FileChange[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  return paths.flatMap((path) => {
    const oldState = before.get(path)
    const newState = after.get(path)
    return oldState?.hash === newState?.hash ? [] : [{ path, before: oldState, after: newState }]
  })
}

function rollback(root: string, before: FileSnapshot, changes: readonly { path: string }[]): void {
  for (const { path } of changes) {
    const target = resolve(root, path)
    const rel = relative(root, target)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) continue
    const previous = before.get(path)
    if (previous === undefined) {
      if (existsSync(target)) unlinkSync(target)
    } else {
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, previous.content)
    }
  }
}

async function runAcceptance(command: string, cwd: string, timeout: number): Promise<{ passed: boolean; output: string }> {
  try {
    const result = await runCommand(command, { cwd, timeout, windowsHide: true, maxBuffer: 1_000_000 })
    return { passed: true, output: `${result.stdout}${result.stderr}`.trim().slice(-800) || '命令退出码为 0' }
  } catch (error: unknown) {
    const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {}
    const output = `${typeof record['stdout'] === 'string' ? record['stdout'] : ''}${typeof record['stderr'] === 'string' ? record['stderr'] : ''}`.trim()
    return { passed: false, output: output.slice(-800) || messageOf(error).slice(0, 800) }
  }
}

function completionMessage(
  command: string,
  changes: readonly { path: string; before: FileState | undefined; after: FileState | undefined }[],
  output: readonly ContentBlock[],
): string {
  const reportLines = extractTextContent(output).trim().split(/\r?\n/)
  const details = changes.length === 0
    ? '<无文件变更>'
    : changes.map((change) => {
      const summary = reportLines.find(line => line.includes(change.path))
      const status = change.before === undefined ? '新增' : change.after === undefined ? '删除' : '修改'
      return `${change.path}：${summary ?? `${status}文件（详见小模型报告）`}`
    }).join('\n')
  const childText = extractTextContent(output).trim()
  return [
    '你声明的那段工作已经完成。',
    `改动文件：${changes.map(change => change.path).join(', ') || '<无>'}`,
    `验收：${command} → 通过`,
    `每个文件的改动要点：\n${details}${childText === '' ? '' : `\n小模型报告：${childText.slice(0, 1000)}`}`,
    '这段工作不要重复。你之前读过的这些文件内容已经过期，编辑前重新读取。',
  ].join('\n')
}

function failureMessage(command: string, changes: readonly { path: string }[], output: string): string {
  const paths = changes.map(change => change.path).join(', ') || '<无>'
  return [
    `你声明的那段工作没有做成，已回滚本次改动（${paths}）。`,
    `验收：${command} → 未通过 + ${output.slice(-800) || '<无输出>'}`,
    '现在由你自己来完成这段工作。',
  ].join('\n')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
