/** Host-side execution of one work-intent segment selected by Decision. */

import { exec, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { createDeveloperMessage, createUserMessage, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, ReasoningEffortId, TokenUsage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { ResolvedDelegationConfig, ResolvedSegmentBudget, ResolvedWrapUpConfig } from './config.ts'
import { boundHandoffText, buildHandoff, type ConversationEntry, type Handoff, type HandoffStats, type HandoffLimits, type PriorSegmentDelivery } from './handoff.ts'
import { toolPaths } from './tool-meta.ts'
import type { TaskContext } from './task-context.ts'
import type { ContextExperimentRun } from './context-experiment.ts'
import type { TaskPackage, TaskPackageAudit } from './task-package.ts'
import type {
  DecisionCandidateConfig,
  DecisionContinuationToolFact,
  DecisionDelegationOutcome,
  DecisionIntentClarity,
  DecisionSegmentDelivery,
  DecisionSegmentPhaseUsage,
  DecisionSegmentRequest,
  DecisionSegmentSettlement,
  DecisionSegmentSettlementKind,
  DecisionSegmentStop,
  DecisionSegmentStopClass,
  DecisionSegmentToolFact,
  DecisionSegmentWrapUp,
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

/** Earlier cheap deliveries retained per Session for the next handoff. */
const PRIOR_DELIVERY_LIMIT = 4

/** Most child tool calls the shared-workspace settlement hands back. */
const CONTINUATION_TOOL_LIMIT = 8

/** Longest single child tool result the shared-workspace settlement hands back. */
const CONTINUATION_RESULT_CHARS = 600

/** One task run's accumulated executor usage, shared by every segment. */
interface SegmentLedger {
  requests: number
  tokens: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'decision-delegation': { kind: 'decision-delegation' }
    'decision-settlement': { kind: 'decision-settlement' }
    'decision-wrap-up': { kind: 'decision-wrap-up' }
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

/** A declared work segment and its runnable acceptance check. */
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

/** One tool call's identity and target, for the settlement evidence. */
interface CallFact {
  readonly name: string
  readonly target: string | undefined
}

/**
 * One segment's work and report budgets.
 *
 * Every limit is split, never extended: the configured per-segment and task-run
 * limits already include the reservable report, so `work + wrapUp === total`.
 * A segment that cannot fund one work request beside the report is not started.
 */
export interface SegmentPlan {
  readonly requests: { readonly work: number; readonly wrapUp: number; readonly total: number }
  readonly tokens: { readonly work: number; readonly wrapUp: number; readonly total: number }
  readonly ms: { readonly work: number; readonly wrapUp: number; readonly total: number }
}

/**
 * Split the remaining budget into a work phase and a reserved report phase.
 *
 * The task-run ledger is read first: a segment only plans what the task can
 * still afford, so the host never runs work to zero and then discovers it
 * cannot ask for a report. Reserves are floors; a limit that cannot leave one
 * work request and one report request yields no plan at all.
 * @param budget - configured per-segment and per-task-run limits.
 * @param wrapUp - configured report reserve.
 * @param ledger - usage this task run already accumulated.
 * @param timeoutMs - child deadline the wall-clock reserve is carved from.
 * @returns the plan, or undefined when the remaining budget cannot fund both phases.
 */
export function planSegmentBudget(
  budget: ResolvedSegmentBudget,
  wrapUp: ResolvedWrapUpConfig,
  ledger: SegmentLedger,
  timeoutMs: number,
): SegmentPlan | undefined {
  const requestsTotal = Math.min(budget.maxRequests, Math.max(0, budget.maxRequestsPerTask - ledger.requests))
  const tokensTotal = Math.min(budget.maxTokens, Math.max(0, budget.maxTokensPerTask - ledger.tokens))
  // The reserve is a floor, never a shortcut: a segment that cannot fund one
  // work request beside the configured report reserve is not started at all.
  if (requestsTotal <= wrapUp.reserveRequests) return undefined
  if (tokensTotal <= wrapUp.reserveTokens) return undefined
  const msTotal = timeoutMs
  if (msTotal <= wrapUp.reserveMs) return undefined
  return {
    requests: { work: requestsTotal - wrapUp.reserveRequests, wrapUp: wrapUp.reserveRequests, total: requestsTotal },
    tokens: { work: tokensTotal - wrapUp.reserveTokens, wrapUp: wrapUp.reserveTokens, total: tokensTotal },
    ms: { work: msTotal - wrapUp.reserveMs, wrapUp: wrapUp.reserveMs, total: msTotal },
  }
}

/**
 * Plan one shared-workspace segment from what the task run can still afford.
 *
 * The whole remaining budget belongs to work: there is no reserved report
 * request, no work/report split, and no plan rejection beyond an exhausted
 * resource. The hard stop at each total is still enforced per response.
 * @param budget - configured per-segment and per-task-run limits.
 * @param ledger - usage this task run already accumulated.
 * @param timeoutMs - child deadline.
 * @returns the plan, or undefined when no request, token, or wall time remains.
 */
export function planContinuationBudget(
  budget: ResolvedSegmentBudget,
  ledger: SegmentLedger,
  timeoutMs: number,
): SegmentPlan | undefined {
  const requests = Math.min(budget.maxRequests, Math.max(0, budget.maxRequestsPerTask - ledger.requests))
  const tokens = Math.min(budget.maxTokens, Math.max(0, budget.maxTokensPerTask - ledger.tokens))
  if (requests <= 0 || tokens <= 0 || timeoutMs <= 0) return undefined
  return {
    requests: { work: requests, wrapUp: 0, total: requests },
    tokens: { work: tokens, wrapUp: 0, total: tokens },
    ms: { work: timeoutMs, wrapUp: 0, total: timeoutMs },
  }
}

/**
 * Per-response executor budget. The host feeds it every child response and tool
 * call and stops the child when a segment or task-run limit is reached; usage
 * the runtime does not report stays unknown instead of being counted as zero.
 *
 * The monitor reports the hard stop separately from the work limit. Reaching
 * the work limit only ends the work phase: the reserved report request is still
 * available, and the host asks for it before anything is disposed.
 */
export class SegmentRunMonitor {
  /** Settled model responses charged to this segment. */
  requests = 0
  /** Tokens reported by those responses. */
  tokens = 0
  /** Responses that omitted token usage. */
  unknownUsage = 0
  private readonly phaseUsage = {
    work: { requests: 0, tokens: 0 },
    wrapUp: { requests: 0, tokens: 0 },
  }
  private phase: 'work' | 'wrapUp' = 'work'
  private stopped = false
  private readonly calls = new Map<string, number>()

  /**
   * @param plan - split work and report budgets for this segment.
   * @param ledger - usage this task run already accumulated across segments.
   * @param detectRepeatedCalls - whether an identical call repeated to the limit stops the run.
   */
  constructor(
    private readonly plan: SegmentPlan,
    private readonly ledger: SegmentLedger,
    private readonly detectRepeatedCalls = true,
  ) {}

  /**
   * Fold one child observation and report a hard stop the host must act on.
   * @param observation - settled model response or started tool call.
   * @returns the first hard-stop reason, if a limit has been reached.
   */
  observe(observation: SegmentObservation): SegmentStop | undefined {
    if (this.stopped) return undefined
    const stop = this.fold(observation)
    if (stop !== undefined) this.stopped = true
    return stop
  }

  /**
   * Check whether the segment should move to its reserve for reporting.
   * @returns the reached work-phase limit while the segment can still report.
   */
  reachedWorkLimit(): 'request_budget' | 'token_budget' | undefined {
    if (this.stopped) return undefined
    if (this.requests >= this.plan.requests.work) return 'request_budget'
    if (this.tokens >= this.plan.tokens.work) return 'token_budget'
    return undefined
  }

  /** End the work phase; later responses belong to the reserved report. */
  enterWrapUp(): void {
    if (this.phase === 'work') this.phase = 'wrapUp'
  }

  /**
   * Read the usage record for this segment's settlement.
   * @returns copies of the work and report totals.
   */
  usage(): { readonly work: { requests: number; tokens: number }; readonly wrapUp: { requests: number; tokens: number } } {
    return {
      work: { ...this.phaseUsage.work },
      wrapUp: { ...this.phaseUsage.wrapUp },
    }
  }

  private fold(observation: SegmentObservation): SegmentStop | undefined {
    switch (observation.kind) {
      case 'response': {
        this.requests += 1
        this.ledger.requests += 1
        this.phaseUsage[this.phase].requests += 1
        const tokens = this.readUsage(observation.usage)
        this.phaseUsage[this.phase].tokens += tokens
        if (this.requests >= this.plan.requests.total) return 'request_budget'
        if (this.tokens >= this.plan.tokens.total) return 'token_budget'
        return undefined
      }
      case 'tool-call': {
        if (!this.detectRepeatedCalls) return undefined
        const key = `${observation.name}\u0000${observation.argumentDigest}`
        const seen = (this.calls.get(key) ?? 0) + 1
        this.calls.set(key, seen)
        return seen >= REPEATED_CALL_LIMIT ? 'repeated_tool_call' : undefined
      }
    }
  }

  private readUsage(usage: TokenUsage | undefined): number {
    if (usage === undefined) {
      this.unknownUsage += 1
      return 0
    }
    const tokens = usage.totalTokens ?? usage.inputTokens + usage.outputTokens
      + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    this.tokens += tokens
    this.ledger.tokens += tokens
    return tokens
  }
}

/**
 * What the explicit segment tool supplied beyond a loop work-intent line.
 *
 * `origin` states where the package came from: `tool` is the parent's explicit
 * declaration, `host` is the automatic trigger's package. Both carry the same
 * budget and scope rules; neither changes what the Decision saw.
 */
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
  /** Parent-authored minimal handover for the automatic path. */
  readonly package?: TaskPackage | undefined
  /** Automatic package attempt, including legacy fallbacks. */
  readonly packageAudit?: TaskPackageAudit
  /** Original task and selected evidence for a packaged executor. */
  readonly taskContext?: TaskContext
  /** Opt-in capture of the assembled and delivered messages. */
  readonly contextExperiment?: ContextExperimentRun
  /** Apply automatic executor tool limits, including package failures; false for the A/B control. */
  readonly restrictTools?: boolean
  /**
   * Task text and claimed user messages the parent has not published yet. The
   * first pre-generation boundary sees them only through the claimed step, so
   * the host seeds the handoff instead of reading them back from the Session.
   */
  readonly seed?: {
    readonly task: string
    readonly conversation: readonly ConversationEntry[]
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
    /** Events observed while the run was live; the artifact and settlement evidence. */
    readonly events: SessionEvent[]
    /** Fold one committed child event: usage, hard stop, and work-limit wrap-up. */
    readonly onEvent: (event: SessionEvent) => void
    /** Claim the report instruction the next step must carry, once. */
    readonly takeWrapUp: () => UserMessage | undefined
  }>()
  /** Earlier cheap deliveries retained for the next segment's handoff. */
  private readonly deliveries = new WeakMap<Session, PriorSegmentDelivery[]>()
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
    // A wrapping-up child receives its report request inside the next step's
    // admitted messages. The step boundary owns that claim, so this is the only
    // point where the instruction can join the request it must shape; the
    // segment's own events decide whether one is pending.
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const run = this.segmentRuns.get(String(agent.session.id))
      if (run === undefined) return decision
      const wrapUp = run.takeWrapUp()
      if (wrapUp === undefined) return decision
      return { kind: 'enter', messages: [...decision.messages, wrapUp] }
    })
    ctx.on('session/event', (session, event) => {
      const run = this.segmentRuns.get(String(session.id))
      if (run !== undefined) {
        run.events.push(event)
        run.onEvent(event)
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
  /**
   * Execute a segment declared through the parent's work-intent line.
   * @param agent - parent Agent.
   * @param option - selected executor.
   * @param decisionId - executor selection recorded in the audit.
   * @param turn - parent turn that owns the segment.
   * @param step - parent step suspended during delegation.
   * @param signal - cancellation for the suspended step.
   * @param intentClarity - Decision's classification of the work intent.
   * @param intentText - parent's declared work-intent line.
   * @param changedFiles - files already changed in this task.
   * @param deliver - parent notification mode.
   * @returns the outcome and any inline settlement notice.
   */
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

    // The plan is read from the shared ledger before the child starts: a segment
    // that cannot fund one work request beside its report is never started, so
    // the host can never run the task ledger to zero and only then discover
    // that no wrap-up is affordable. A shared-workspace continuation reserves no
    // report, so its whole remaining allowance is the work budget.
    const ledger = this.ledgerOf(session)
    const shared = this.config.continuation === 'shared_workspace'
    const legacyWrapUp = this.config.wrapUp
    const plan = explicit === undefined
      ? undefined
      : shared
        ? planContinuationBudget(explicit.budget, ledger, this.config.timeoutMs)
        : legacyWrapUp === undefined
          ? undefined
          : planSegmentBudget(explicit.budget, legacyWrapUp, ledger, this.config.timeoutMs)
    if (explicit !== undefined && plan === undefined) {
      this.audit({
        kind: 'delegation/blocked', decisionId, turn, step,
        candidateId: option.candidate.id, reason: 'cheap_budget_exhausted',
        ledgerRequests: ledger.requests, ledgerTokens: ledger.tokens,
      })
      return this.blocked(option, 'cheap_budget_exhausted')
    }
    const taskPackage = explicit?.origin === 'host' ? explicit.package : undefined
    const handoff = explicit === undefined || taskPackage !== undefined
      ? undefined : this.handoffFor(session, changedFiles, shared, explicit.seed)
    const cwd = resolve(session.header.cwd ?? process.cwd())
    const before = snapshot(cwd)
    const childController = new AbortController()
    const started = performance.now()
    const runId = randomUUID()
    const brief = taskPackage !== undefined && plan !== undefined
      ? explicit?.taskContext?.parts === undefined
        ? buildTaskPackageBrief(taskPackage, cwd, changedFiles, plan, explicit?.taskContext?.text)
        : buildContextPipelineBrief(taskPackage, cwd, changedFiles, plan, explicit.taskContext.parts, this.config.childTools.allow)
      : explicit === undefined || plan === undefined || handoff === undefined
        ? buildBrief(intent, cwd, changedFiles)
        : shared
          ? buildContinuationBrief(explicit, cwd, changedFiles, handoff, plan)
          : buildPackageBrief(explicit, cwd, changedFiles, handoff, plan)
    if (explicit?.contextExperiment !== undefined) {
      try {
        explicit.contextExperiment.writePrompt(brief)
      } catch (error: unknown) {
        this.audit({
          kind: 'delegation/blocked', decisionId, turn, step, runId, reason: 'context_artifact_write_failed',
          detail: messageOf(error), contextExperimentDir: explicit.contextExperiment.directory,
        })
        return this.blocked(option, 'context_artifact_write_failed')
      }
    }
    this.budgets.set(session, (this.budgets.get(session) ?? 0) + 1)
    let activation: Awaited<ReturnType<SubagentRuntimePort['startActivation']>>
    try {
      activation = await runtime.startActivation({
        provider: this.config.provider,
        ...explicit?.origin === 'host' && explicit.restrictTools === true
          ? { toolFilter: { allow: this.config.childTools.allow } } : {},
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

    this.audit({
      kind: 'delegation/start', decisionId, turn, step, candidateId: option.candidate.id, runId,
      ...intentClarity === undefined ? {} : { intentClarity },
      ...explicit === undefined ? {} : { segmentOrigin: explicit.origin ?? 'tool' },
      ...explicit?.packageAudit === undefined ? {} : { package: explicit.packageAudit },
      ...explicit?.taskContext === undefined ? {} : { contextSelection: explicit.taskContext.audit },
      ...explicit?.contextExperiment === undefined ? {} : { contextExperimentDir: explicit.contextExperiment.directory },
      ...plan === undefined ? {} : { plan },
      ...handoff === undefined ? {} : { context: handoff.stats },
    })
    let stop: SegmentStop | undefined
    let hardStop: SegmentStop | undefined
    let childSessionId: string | undefined
    let childEvents: readonly SessionEvent[] = []
    let disposed = false
    let disposeFailure: string | undefined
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
    let wrapUpEntered = false
    let wrapUpReason: SegmentStop | undefined
    let wrapUpStartedAt: number | undefined
    let workDeadlinePassed = false
    let wrapUpRequested = false
    let pendingWrapUp: UserMessage | undefined
    let callsInStep = 0
    let activeMonitor: SegmentRunMonitor | undefined
    let workTimer: NodeJS.Timeout | undefined
    let hardTimer: NodeJS.Timeout | undefined
    const restrictions: (() => void)[] = []
    if (explicit !== undefined && plan !== undefined) {
      const child = this.childAgent(activation.childId)
      if (child !== undefined) {
        childSessionId = String(child.session.id)
        const events: SessionEvent[] = []
        childEvents = events
        const monitor = new SegmentRunMonitor(plan, ledger, !shared)
        activeMonitor = monitor
        const stopChild = (reason: SegmentStop): void => {
          // A wrap-up already set the work-phase stop; that must not suppress the
          // host's own hard stop, which still has to dispose the child.
          if (hardStop !== undefined) return
          hardStop = reason
          if (stop === undefined) stop = reason
          void disposeOnce().then((error) => {
            if (error !== undefined) disposeFailure = error
          })
        }
        const enterWrapUp = (reason: SegmentStop): void => {
          if (wrapUpEntered) return
          // The current tool batch must settle first: a wrap-up instruction
          // appended while a call is in flight would be claimed by the next
          // step anyway, and the result of the in-flight call is evidence the
          // report needs.
          if (hasUnsettledToolCall(events)) {
            wrapUpRequested = true
            wrapUpReason = reason
            return
          }
          wrapUpEntered = true
          wrapUpRequested = false
          wrapUpReason = reason
          wrapUpStartedAt = performance.now()
          // The work phase ends because of this limit; the run itself continues
          // into the reserved report, so this is not a hard stop.
          if (stop === undefined) stop = reason
          monitor.enterWrapUp()
          pendingWrapUp = wrapUpMessage(reason, {
            plan,
            monitor,
            elapsedMs: Math.max(0, Math.round(performance.now() - started)),
          })
          // The restriction mutates tool layers and must not run inside the
          // step boundary's own append publication; one microtask is enough
          // because the next step resolves its tools asynchronously.
          queueMicrotask(() => {
            if (disposed) return
            this.hideTools(child, restrictions, { decisionId, runId })
            this.audit({
              kind: 'delegation/wrap-up', decisionId, turn, step, runId,
              reason, requests: monitor.requests, tokens: monitor.tokens,
              ...childSessionId === undefined ? {} : { childSessionId },
            })
          })
        }
        const onEvent = (event: SessionEvent): void => {
          if (event.type === 'step/start') {
            callsInStep = 0
            return
          }
          if (event.type === 'tool/call') callsInStep += 1
          const observation = segmentObservationOf(event)
          const reason = observation === undefined ? undefined : monitor.observe(observation)
          if (reason !== undefined) {
            stopChild(reason)
            return
          }
          // A shared-workspace continuation has no report phase: the run ends
          // only at its resource limit, its own completion, or cancellation.
          if (shared) return
          if (wrapUpEntered) return
          // A step closes only after its tool batch settled, so this is the
          // point where the report can be requested without cancelling work the
          // model just generated. A step without a tool call ends the turn, so
          // it needs no report request.
          if (event.type !== 'step/end' || callsInStep === 0) return
          const limit = monitor.reachedWorkLimit()
            ?? (workDeadlinePassed ? 'host_timeout' : undefined)
            ?? (wrapUpRequested ? wrapUpReason ?? 'request_budget' : undefined)
          if (limit !== undefined) enterWrapUp(limit)
        }
        this.segmentRuns.set(childSessionId, {
          events,
          onEvent,
          takeWrapUp: () => {
            const message = pendingWrapUp
            pendingWrapUp = undefined
            return message
          },
        })
        if (!shared) {
          workTimer = setTimeout(() => {
            workDeadlinePassed = true
            wrapUpRequested = true
            wrapUpReason = 'host_timeout'
          }, plan.ms.work)
        }
        hardTimer = setTimeout(() => { stopChild('host_timeout') }, plan.ms.total)
        this.audit({
          kind: 'delegation/observed', decisionId, runId, childSessionId,
          plan,
          ...handoff === undefined ? {} : { contextDigest: handoff.stats.digest },
        })
      }
    }

    let timeout: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const totalMs = plan?.ms.total ?? this.config.timeoutMs
    const interrupt = new Promise<'timeout' | 'cancelled'>((resolveInterrupt) => {
      timeout = setTimeout(() => { resolveInterrupt('timeout') }, totalMs)
      onAbort = () => { resolveInterrupt('cancelled') }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) resolveInterrupt('cancelled')
    })
    let result: Awaited<typeof activation.result> | undefined
    let failure: string | undefined
    try {
      const settled = await Promise.race([
        activation.result.then(value => ({ kind: 'result' as const, value }), (error: unknown) => ({ kind: 'error' as const, error })),
        interrupt.then(reason => ({ kind: reason })),
      ])
      if (settled.kind === 'result') result = settled.value
      else if (settled.kind === 'error') failure = messageOf(settled.error)
      else failure = settled.kind === 'timeout' ? '小模型执行超时' : '父请求已取消'
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      if (workTimer !== undefined) clearTimeout(workTimer)
      if (hardTimer !== undefined) clearTimeout(hardTimer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      for (const release of restrictions) {
        try { release() } catch { /* The restriction is an effect; its release never changes the settlement. */ }
      }
    }

    // A shared-workspace continuation always quiesces the child before the
    // workspace snapshot and the parent's resume: a late writer must not overlap
    // the parent's next step. The legacy path disposes only when the run did not
    // complete normally.
    let quiesced = true
    if (shared) {
      const lateFailure = await disposeOnce()
      if (lateFailure !== undefined) disposeFailure = lateFailure
      quiesced = disposeFailure === undefined
    } else if (failure !== undefined || result?.stopReason !== 'completed' || hardStop !== undefined) {
      const disposeError = await disposeOnce()
      if (disposeError !== undefined) failure = `${failure ?? result?.stopReason ?? 'host_stop'}: ${disposeError}`
    }
    if (childSessionId !== undefined) this.segmentRuns.delete(childSessionId)

    const after = snapshot(cwd)
    const changes = changedSet(before, after)
    const elapsedMs = Math.max(0, Math.round(performance.now() - started))
    const finishedAt = performance.now()
    const phases = activeMonitor === undefined ? undefined : {
      work: {
        ...activeMonitor.usage().work,
        durationMs: Math.max(0, Math.round((wrapUpStartedAt ?? finishedAt) - started)),
      },
      wrapUp: {
        ...activeMonitor.usage().wrapUp,
        durationMs: wrapUpStartedAt === undefined ? 0 : Math.max(0, Math.round(finishedAt - wrapUpStartedAt)),
      },
    }
    if (explicit !== undefined && plan !== undefined) {
      // A hard stop is the run's actual terminal cause even when the work phase
      // had already ended in a wrap-up; the wrap-up record keeps the trigger.
      const finalStop = hardStop ?? stop
      const settlement = shared
        ? this.settleContinuation({
          explicit,
          cwd,
          before,
          changes,
          ...result === undefined ? {} : { result },
          ...failure === undefined ? {} : { failure },
          ...finalStop === undefined ? {} : { stop: finalStop },
          events: childEvents,
          ...childSessionId === undefined ? {} : { childSessionId },
          elapsedMs,
          runId,
          quiesced,
          ...handoff === undefined ? {} : { handoff },
        })
        : await this.settleExplicit({
          explicit,
          cwd,
          before,
          changes,
          ...result === undefined ? {} : { result },
          ...failure === undefined ? {} : { failure },
          ...finalStop === undefined ? {} : { stop: finalStop },
          events: childEvents,
          ...childSessionId === undefined ? {} : { childSessionId },
          elapsedMs,
          runId,
          ...phases === undefined ? {} : { phases },
          wrapUp: {
            entered: wrapUpEntered,
            // oxlint-disable-next-line typescript/no-unnecessary-condition -- Awaited child events can enter wrap-up.
            completed: wrapUpEntered && result?.stopReason === 'completed'
              && extractTextContent(result.output).trim() !== ''
              && answeredWrapUpRequest(childEvents),
            ...wrapUpReason === undefined ? {} : { reason: wrapUpReason },
          },
          ...handoff === undefined ? {} : { handoff },
        })
      const message = settlementMessage(settlement)
      if (explicit.contextExperiment !== undefined) {
        const initial = childEvents.find(event => event.type === 'user/message' && String(event.data.source.kind) === 'agent-message')
        const observed = initial?.type === 'user/message' ? initial.data.content : undefined
        try {
          explicit.contextExperiment.write('delivery.json', {
            childSessionId, stop: settlement.stop, answer: settlement.delivery.answer, files: settlement.files,
            handoff: observed, handoffMatches: observed !== undefined && extractTextContent(observed.slice(1)) === brief,
            requestHeaders: childEvents.filter(event => event.type === 'request/header').map(event => event.data.header),
            system: childEvents.filter(event => event.type === 'system/message').map(event => event.data.message),
            runtimeMessages: childEvents.filter(event => event.type === 'user/message' && String(event.data.source.kind) === 'runtime-context'),
            usage: childEvents.filter(event => event.type === 'assistant/message').map(event => ({
              step: event.data.step, usage: event.data.usage,
            })),
            toolCalls: settlement.delivery.toolCalls, requests: settlement.requests,
            tokens: settlement.tokens, unknownUsageRequests: settlement.unknownUsageRequests, durationMs: settlement.durationMs,
          })
        } catch (error: unknown) {
          this.audit({
            kind: 'delegation/context-artifact-write-failed', decisionId, runId, childSessionId,
            contextExperimentDir: explicit.contextExperiment.directory, detail: messageOf(error),
          })
        }
      }
      this.recordDelivery(session, step, settlement)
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
   * Build the execution-context handoff for one segment from the parent's own
   * current-turn tool results and the answers earlier segments delivered.
   *
   * The parent Session is the only source: the handoff reads what the host
   * already recorded, so no model is asked for a package and no provider-native
   * replay data is copied. A shorter budget drops the oldest evidence and says
   * how many entries it omitted.
   * @param session - parent Session that owns the work.
   * @param changedFiles - paths already changed in this task run.
   * @returns the bounded handoff and what it carries.
   */
  private handoffFor(
    session: Session,
    changedFiles: readonly string[],
    shared: boolean,
    seed: ExplicitSegment['seed'],
  ): Handoff {
    const limits = this.config.handoff
    const recorded = shared ? conversationOf(session, limits) : []
    const conversation = mergeConversation(recorded, seed?.conversation ?? [], limits.maxConversation)
    return buildHandoff({
      changedFiles,
      prior: this.deliveries.get(session) ?? [],
      // oxlint-disable-next-line typescript/no-deprecated -- Preserve the legacy handoff's exact parent history.
      events: currentTurnEvents(session.snapshotEvents()),
      ...conversation.length === 0 ? {} : { conversation },
      ...shared && seed !== undefined && seed.task.trim() !== '' ? { task: seed.task } : {},
      cwd: session.header.cwd,
      limits,
    })
  }

  /** Retain one delivered settlement so the next segment starts from its result. */
  private recordDelivery(session: Session, step: number, settlement: DecisionSegmentSettlement): void {
    const prior = this.deliveries.get(session) ?? []
    this.deliveries.set(session, [...prior, {
      step,
      kind: settlement.kind,
      stopClass: settlement.stop.class,
      answer: settlement.delivery.answer,
      files: settlement.files,
    }].slice(-PRIOR_DELIVERY_LIMIT))
  }

  /**
   * Hide every tool the child can currently see, so the report phase cannot
   * keep reading, editing, or starting background work. The restriction is an
   * agent-scoped effect released after the run; a failure is audited and never
   * changes the settlement.
   * @param child - wrapping-up child Agent.
   * @param restrictions - releases collected for the run's teardown.
   * @param audit - correlation fields for the audit line.
   */
  private hideTools(child: Agent, restrictions: (() => void)[], audit: Record<string, unknown>): void {
    const tools = child.ctx.get('tools')
    if (tools === undefined) {
      this.audit({ kind: 'delegation/wrap-up-tools-unavailable', ...audit })
      return
    }
    const names = tools.definitions(child).map(definition => definition.name)
    if (names.length === 0) return
    try {
      restrictions.push(child.ctx.tools.restrict({ deny: names }))
      this.audit({ kind: 'delegation/wrap-up-tools-hidden', ...audit, tools: names })
    } catch (error: unknown) {
      this.audit({ kind: 'delegation/wrap-up-tools-failed', ...audit, reason: messageOf(error) })
    }
  }

  /**
   * Ask the child for its final report from the work it already completed.
   *
   * The message joins the next step's admitted input, so the child's own
   * history stays the input; the tool restriction and the numbers come from the
   * host's plan. A rejected restriction is audited later and never changes the
   * settlement.
   */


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
    /** Split work and report usage of this segment. */
    readonly phases?: { readonly work: DecisionSegmentPhaseUsage; readonly wrapUp: DecisionSegmentPhaseUsage }
    /** Whether the reserved report ran, and whether a final answer arrived from it. */
    readonly wrapUp: DecisionSegmentWrapUp
    /** What the handoff carried into this segment. */
    readonly handoff?: Handoff | undefined
  }): Promise<DecisionSegmentSettlement> {
    const { explicit, cwd, before, changes, result, failure, stop, events, childSessionId, elapsedMs, runId } = args
    const files = changes.map(change => change.path)
    const outOfScope = files.filter(path => !withinScope(path, explicit.scopePrefixes))
    const unsettled = hasUnsettledToolCall(events)
    const command = explicit.request.acceptance.trim()
    const delivery = deliveryOf(events, result?.output ?? [], cwd, args.wrapUp.entered)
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
      delivered: delivery.answerSource === 'final' || delivery.answerSource === 'wrap-up',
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
        ...args.handoff === undefined ? {} : {
          context: { text: args.handoff.text, stats: args.handoff.stats },
        },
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
          ...args.phases === undefined ? {} : { phases: args.phases },
          wrapUp: args.wrapUp,
          ...args.handoff === undefined ? {} : { context: args.handoff.stats },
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
      ...args.phases === undefined ? {} : { phases: args.phases },
      wrapUp: args.wrapUp,
      ...args.handoff === undefined ? {} : { context: args.handoff.stats },
    }
  }

  /**
   * Record what one shared-workspace continuation left behind.
   *
   * There is no quality gate: a failing check, a partial edit, a missing final
   * answer, a budget stop, and a model error all keep the workspace exactly as
   * the executor left it. The host records the stop, the changed paths, the
   * measured diff, the child's tool calls with bounded results, the delivered
   * text, and whether the child was quiesced. Correctness stays with the parent.
   * @param args - the run's observed facts.
   * @returns the settlement the parent receives once.
   */
  private settleContinuation(args: {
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
    readonly quiesced: boolean
    readonly handoff?: Handoff | undefined
  }): DecisionSegmentSettlement {
    const { explicit, cwd, before, changes, result, failure, stop, events, childSessionId, elapsedMs, runId } = args
    const files = changes.map(change => change.path)
    const delivery = deliveryOf(events, result?.output ?? [], cwd, false)
    const stopFacts = segmentStopOf({ failure, stop, result })
    const unsettledCalls = unsettledCallCount(events)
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
        ...args.handoff === undefined ? {} : {
          context: { text: args.handoff.text, stats: args.handoff.stats },
        },
        record: {
          kind: 'continued_workspace',
          stop: stopFacts,
          files,
          unsettledCalls,
          quiesced: args.quiesced,
          delivery,
          hostFailure: failure ?? null,
          childSessionId: childSessionId ?? null,
          requests: this.requestsOf(events),
          tokens: this.tokensOf(events),
          elapsedMs,
          ...args.handoff === undefined ? {} : { context: args.handoff.stats },
        },
      })
    return {
      kind: 'continued_workspace',
      stop: stopFacts,
      files,
      delivery,
      acceptance: {
        command: '',
        ran: false,
        passed: false,
        output: '宿主不运行验收命令；执行者运行过的检查见工具调用证据',
      },
      ...childSessionId === undefined ? {} : { childSessionId },
      ...artifact === undefined ? {} : {
        artifactDir: artifact.dir,
        ...artifact.patchSha256 === undefined ? {} : { patchSha256: artifact.patchSha256 },
      },
      requests: this.requestsOf(events),
      tokens: this.tokensOf(events),
      unknownUsageRequests: this.unknownUsageOf(events),
      durationMs: elapsedMs,
      rolledBack: false,
      ...args.handoff === undefined ? {} : { context: args.handoff.stats },
      continuation: {
        ...artifact?.diffStat === undefined ? {} : { diffStat: artifact.diffStat },
        tools: continuationToolFacts(events, cwd),
        unsettledCalls,
        quiesced: args.quiesced,
        ...artifact?.patchPath === undefined ? {} : { patchPath: artifact.patchPath },
      },
    }
  }

  private requestsOf(events: readonly SessionEvent[]): number {
    return events.filter(event => countAssistantSettlement(event)).length
  }

  private tokensOf(events: readonly SessionEvent[]): number {
    let total = 0
    for (const event of events) {
      const usage = assistantSettlementUsage(event)
      if (usage === undefined) continue
      total += usage.totalTokens ?? usage.inputTokens + usage.outputTokens
        + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    }
    return total
  }

  private unknownUsageOf(events: readonly SessionEvent[]): number {
    return events.filter(event => countAssistantSettlement(event) && assistantSettlementUsage(event) === undefined).length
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

/**
 * Read a work-intent line with an executable acceptance check.
 * @param text - assistant text containing the declaration.
 * @returns the declared line and check, if present.
 */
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
 * Whether one durable event settles exactly one provider request.
 *
 * The Agent Loop commits a completed request as `assistant/message` and a
 * failed or aborted one as `assistant/attempt`; it never commits both for the
 * same request. Counting either event is therefore one request, including an
 * attempt whose request failed after the provider reported its usage.
 * @param event - committed child event.
 * @returns whether the event counts toward the executor request budget.
 */
function countAssistantSettlement(event: SessionEvent): boolean {
  return event.type === 'assistant/message' || event.type === 'assistant/attempt'
}

/**
 * Read the provider usage one durable Assistant settlement reports.
 *
 * The `assistant/message` event carries its usage field for a completed
 * request; every settlement also embeds the provider's last `usage` chunk in
 * its stream, which is the only place a failed attempt reports what it spent.
 * A settlement without either is genuinely unknown and stays undefined.
 * @param event - committed child event.
 * @returns the reported usage, or undefined when the runtime reported none.
 */
export function assistantSettlementUsage(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

/**
 * Reduce one child Session event to the fact the budget monitor needs.
 * @param event - committed child event.
 * @returns the observation, or undefined for events the monitor ignores.
 */
export function segmentObservationOf(event: SessionEvent): SegmentObservation | undefined {
  if (countAssistantSettlement(event)) {
    const usage = assistantSettlementUsage(event)
    return { kind: 'response', ...usage === undefined ? {} : { usage } }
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
 * Whether the child answered after the host asked for its reserved report.
 *
 * The report request is a `decision-wrap-up` user message appended to the
 * child's own step. Text recorded before it belongs to the work phase, so a
 * run that stopped without answering must never be delivered as a report.
 * @param events - child Session events recorded while the segment ran.
 * @returns whether an assistant settlement follows the report request.
 */
function answeredWrapUpRequest(events: readonly SessionEvent[]): boolean {
  let requested = false
  for (const event of events) {
    if (event.type === 'user/message' && event.data.source.kind === 'decision-wrap-up') {
      requested = true
      continue
    }
    if (requested && event.type === 'assistant/message') return true
  }
  return false
}

/**
 * Summarize the executor's settled tool calls from its child Session.
 *
 * The activation result is the final answer. When the host ended the work phase
 * and the reserved report produced the answer, the source names that report;
 * when the child was stopped before producing one, its last assistant text is
 * still delivered as a bounded partial result, labeled as the last visible text
 * rather than a conclusion.
 * @param events - child Session events recorded while the segment ran.
 * @param output - activation result content.
 * @param cwd - workspace root the call targets are made relative to.
 * @param wrapUpEntered - whether the host asked for a reserved final report.
 * @returns the most recent settled calls, the total count, and the delivered text.
 */
export function deliveryOf(
  events: readonly SessionEvent[],
  output: readonly ContentBlock[],
  cwd: string,
  wrapUpEntered: boolean,
): DecisionSegmentDelivery {
  const settled = new Map<string, DecisionSegmentToolFact>()
  let toolCalls = 0
  for (const event of events) {
    if (event.type === 'tool/call') toolCalls += 1
    else if (event.type === 'tool/result') {
      const callId = String(event.data.message.toolCallId)
      const call = callFactOf(events, callId, cwd)
      settled.set(callId, {
        name: call?.name ?? 'unknown',
        status: event.data.message.isError === true ? 'failed' : 'completed',
        ...call?.target === undefined ? {} : { target: call.target },
      })
    }
  }
  const final = extractTextContent(output).trim()
  const fallback = final === '' ? lastAssistantText(events) : ''
  const answered = wrapUpEntered && answeredWrapUpRequest(events)
  const source = final !== ''
    ? answered ? 'wrap-up' : wrapUpEntered ? 'last-message' : 'final'
    : fallback !== '' ? 'last-message' : 'none'
  const bounded = boundAnswer(final !== '' ? final : fallback)
  return {
    answer: bounded.answer,
    answerTruncated: bounded.truncated,
    answerSource: source,
    tools: [...settled.values()].slice(-DELIVERY_TOOL_LIMIT),
    toolCalls,
  }
}

/** Read one call's name and bounded target for the settlement evidence. */
function callFactOf(events: readonly SessionEvent[], callId: string, cwd: string): CallFact | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'tool/call' || String(event.data.callId) !== callId) continue
    const paths = safeToolPaths(cwd, event.data.name, event.data.arguments)
    return { name: event.data.name, target: paths[0] }
  }
  return undefined
}

/** Read a call's declared paths without letting an unparsable argument break settlement. */
function safeToolPaths(cwd: string, tool: string, argumentsText: string): readonly string[] {
  try {
    return toolPaths(cwd, tool, JSON.parse(argumentsText) as unknown)
  } catch {
    return []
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
 * File changes and the stop reason are independent: a segment that delivered a
 * conclusion through its final answer or its reserved report is
 * `read_only_completed` even though no file changed, while an interrupted run
 * without such an answer is `no_change`. Only a real conclusion counts: a plan
 * echoed from an unfinished run is not a delivery. A scoped, settled change is
 * worth returning even when the check failed: the parent can read and repair
 * it. Only an out-of-scope change or a run whose tool call never settled is
 * unsafe.
 * @param facts - changed count, out-of-scope count, tool-call settlement, acceptance, stop class, delivered conclusion.
 * @returns the settlement kind the parent is told.
 */
export function classifySegment(facts: {
  readonly changedFiles: number
  readonly outOfScope: number
  readonly unsettledToolCall: boolean
  readonly acceptanceRan: boolean
  readonly acceptancePassed: boolean
  readonly stopClass: DecisionSegmentStopClass
  /** Whether the run produced a final answer, not merely a last visible message. */
  readonly delivered: boolean
}): DecisionSegmentSettlementKind {
  if (facts.unsettledToolCall || facts.outOfScope > 0) return 'unsafe_or_unknown'
  if (facts.changedFiles === 0) {
    return facts.delivered ? 'read_only_completed' : 'no_change'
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
function buildPackageBrief(
  explicit: ExplicitSegment,
  cwd: string,
  changedFiles: readonly string[],
  handoff: Handoff,
  plan: SegmentPlan,
): string {
  const request = explicit.request
  const budget = `Your segment budget: ${String(plan.requests.total)} model requests in total, of which `
    + `${String(plan.requests.wrapUp)} is reserved for your final report, so you have at most `
    + `${String(plan.requests.work)} work requests; about ${String(plan.tokens.total)} tokens, of which `
    + `${String(plan.tokens.wrapUp)} is reserved for the report; ${String(Math.round(plan.ms.total / 1000))} seconds in total, `
    + `of which ${String(Math.round(plan.ms.wrapUp / 1000))} is reserved for the report. When the work allowance runs out, `
    + 'the host ends the work phase, hides every tool, and asks for that report once.'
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
    `Already changed files: ${changedFiles.length === 0 ? '(no file reported changed; earlier investigation may still exist in the execution context below)' : changedFiles.join(', ')}`,
    budget,
    '',
    handoff.text,
    '',
    'Work directly in this repository path. Change only files under the allowed paths. Preserve the stated invariants. Do not use the network: no curl, wget, pip download, and no fetching upstream patches, tests, issues, or reference solutions. Do not ask the parent anything; it cannot answer while you run. Do not message other agents: your final answer is the only result the host delivers.',
    'Start from the execution context above instead of re-reading the same files and repeating the same git or directory checks. Inspect only what the segment still needs.',
    'Your run may stop before the segment is complete. A partial, safely scoped change is still useful, so finish the file you are editing instead of starting new files you cannot finish.',
    'Your final answer is delivered to the parent verbatim. Report: what you completed, each changed path with a one-line summary, the checks you ran and their results, what remains undone, and anything you are uncertain about. Do not paste whole files. If the host asks for the final report, report only facts you already verified.',
  ].join('\n')
}

/**
 * Read the parent's own visible messages for the executor's context.
 *
 * Only source-authored user messages and the visible text of assistant messages
 * are taken: reasoning, tool calls, signatures, and host settlement messages are
 * not copied. The entry cap is the configured handoff limit.
 * @param session - parent Session whose derived messages are read.
 * @param limits - configured handoff limits.
 * @returns the newest conversation entries, oldest first.
 */
function conversationOf(session: Session, limits: HandoffLimits): readonly ConversationEntry[] {
  const entries: ConversationEntry[] = []
  for (const message of session.deriveMessages()) {
    if (message.role === 'user') {
      if (message.source.kind !== 'user') continue
      const text = extractTextContent(message.content).trim()
      if (text !== '') entries.push({ role: 'user', text })
      continue
    }
    if (message.role !== 'assistant') continue
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
    if (text !== '') entries.push({ role: 'assistant', text })
  }
  return entries.slice(-limits.maxConversation)
}

/**
 * Merge the Session's recorded conversation with the claimed messages of the
 * current step. A message that was already published appears once, and only the
 * newest entries within the configured cap are kept.
 * @param recorded - visible messages the Session already published.
 * @param claimed - user messages the step claims but has not published yet.
 * @param max - most entries the handoff may carry.
 * @returns deduplicated entries, oldest first.
 */
function mergeConversation(
  recorded: readonly ConversationEntry[],
  claimed: readonly ConversationEntry[],
  max: number,
): readonly ConversationEntry[] {
  const merged: ConversationEntry[] = []
  const index = new Map<string, number>()
  for (const entry of [...recorded, ...claimed]) {
    const text = entry.text.trim()
    if (text === '') continue
    const key = `${entry.role}\u0000${text}`
    const existing = index.get(key)
    if (existing !== undefined) {
      merged[existing] = { role: entry.role, text }
      continue
    }
    index.set(key, merged.length)
    merged.push({ role: entry.role, text })
  }
  return merged.slice(-max)
}

/**
 * The brief one shared-workspace executor receives.
 *
 * It names the original task through the handed-off conversation, says that
 * investigation, editing, testing, and repair are all allowed, states that
 * partial work is kept, and says the parent continues afterwards. It neither
 * requires a formal report nor forbids re-reading a file.
 */
function buildContinuationBrief(
  explicit: ExplicitSegment,
  cwd: string,
  changedFiles: readonly string[],
  handoff: Handoff,
  plan: SegmentPlan,
): string {
  const request = explicit.request
  return [
    'Continue the original task from the existing workspace state. The parent model is suspended and resumes '
      + 'after you stop; its own history, the settled tool results, and the current files are handed off below.',
    '',
    `Goal: ${request.goal.trim()}`,
    `Repository path: ${cwd}`,
    `Already changed files: ${changedFiles.length === 0 ? 'none reported by the host' : changedFiles.join(', ')}`,
    '',
    handoff.text,
    '',
    'You may investigate, modify, run tests, and fix what you find. Work directly in this repository path with the '
      + 'tools you already have. Existing partial work is kept as it is; do not discard or revert it because it is '
      + 'incomplete or because a check fails.',
    'You do not need to finish the whole task and you do not need to produce a formal report. Stop when you reach a '
      + 'natural point or a resource limit; the host keeps the workspace, your tool results, and any answer you '
      + 'leave, and hands them to the parent, which decides what is correct and what to keep, change, or undo.',
    `Budget: ${String(plan.requests.total)} model requests, about ${String(plan.tokens.total)} tokens, `
      + `${String(Math.round(plan.ms.total / 1000))} seconds. The host stops the run at these limits; no report `
      + 'request is reserved.',
  ].join('\n')
}

/**
 * Compose the automatic executor's small, self-contained handover.
 * @param pkg - validated parent outcome and entry paths.
 * @param cwd - repository directory.
 * @param changedFiles - host-observed changed paths.
 * @param plan - limits enforced by the host.
 * @param context - optional original task and selected evidence.
 * @returns the complete child prompt without parent history.
 */
export function buildTaskPackageBrief(
  pkg: TaskPackage,
  cwd: string,
  changedFiles: readonly string[],
  plan: SegmentPlan,
  context?: string,
): string {
  return [
    '你接手这个仓库里的一小步工作。父模型已暂停，它的对话不可用；开始所需的一切都在下面。',
    '',
    `短期目的：${pkg.goal}`,
    `值得先读的入口：${pkg.files.length === 0 ? '未指定，自行定位入口文件' : pkg.files.join(', ')}`,
    `仓库路径： ${cwd}`,
    `已改动文件：${changedFiles.length === 0 ? '宿主未报告' : changedFiles.join(', ')}`,
    ...context === undefined || context === '' ? [] : ['', context],
    '',
    '可以读任何文件，但不要通读仓库：从上列文件出发，需要什么读什么，读完即动手。',
    '改动限定在上述文件内；如果必须改其他文件，先停下并在答复里说明，不要直接改。',
    '单次 edit 的 new_string 不超过 20 行，大改动拆成多次。',
    '不要联网、不要查找上游补丁或参考实现，只从本仓库解决；结束时报告改了哪些文件。',
    '不要运行后台命令。',
    '你不需要做完整任务，也不需要写正式报告。到自然停顿点或额度上限就停；宿主会保留工作区、你的工具结果和你留下的答复，交给父模型判断。',
    '',
    `额度：${String(plan.requests.total)} 次模型请求，约 ${String(plan.tokens.total)} tokens，${String(Math.round(plan.ms.total / 1000))} 秒。宿主到限即停。`,
  ].join('\n')
}

function buildContextPipelineBrief(
  pkg: TaskPackage, cwd: string, changedFiles: readonly string[], plan: SegmentPlan,
  parts: NonNullable<TaskContext['parts']>, allowedTools: readonly string[],
): string {
  const instructions = pkg.instructions?.map((instruction, index) => `${index + 1}. ${instruction}`) ?? []
  return [
    '你接手父 Agent 交给你的一小步工作。',
    '',
    '原始用户任务与约束：',
    parts.task,
    '',
    `短期目的：${pkg.goal}`,
    ...instructions.length === 0 ? [] : ['父 Agent 指令：', ...instructions],
    `值得先读的入口：${pkg.files.length === 0 ? '未指定，自行定位入口文件' : pkg.files.join(', ')}`,
    `仓库路径：${cwd}`,
    `已改动文件：${changedFiles.length === 0 ? '宿主未报告' : changedFiles.join(', ')}`,
    '',
    `允许的工具：${allowedTools.join(', ')}`,
    '按用户约束完成本次子任务。若指令冲突，向父 Agent 报告。已观察证据作为参考。',
    `额度：${plan.requests.total} 次模型请求，约 ${plan.tokens.total} tokens，${Math.round(plan.ms.total / 1000)} 秒。`,
    '',
    `交回结果：${pkg.deliverable ?? '报告该子任务的发现和相关证据。'}`,
    ...parts.evidence === '' ? [] : ['', parts.evidence],
  ].join('\n')
}

/**
 * Pair the child's settled tool calls with their bounded results, newest last.
 * Only what the child Session recorded is used; nothing is inferred about
 * whether a result is correct.
 * @param events - child Session events recorded while the segment ran.
 * @param cwd - workspace root the call targets are made relative to.
 * @returns at most the configured number of bounded calls with their results.
 */
function continuationToolFacts(
  events: readonly SessionEvent[],
  cwd: string,
): readonly DecisionContinuationToolFact[] {
  const calls = new Map<string, { readonly name: string; readonly target: string | undefined }>()
  const facts: DecisionContinuationToolFact[] = []
  for (const event of events) {
    if (event.type === 'tool/call') {
      const paths = safeToolPaths(cwd, event.data.name, event.data.arguments)
      calls.set(String(event.data.callId), { name: event.data.name, target: paths[0] })
      continue
    }
    if (event.type !== 'tool/result') continue
    const call = calls.get(String(event.data.message.toolCallId))
    const text = event.data.message.content
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('').trim()
    const bounded = boundHandoffText(text, CONTINUATION_RESULT_CHARS)
    facts.push({
      name: call?.name ?? 'unknown',
      ...call?.target === undefined ? {} : { target: call.target },
      status: event.data.message.isError === true ? 'failed' : 'completed',
      result: bounded.text,
      truncated: bounded.truncated,
    })
  }
  return facts.slice(-CONTINUATION_TOOL_LIMIT)
}

/**
 * Count the child's tool calls that never received a result. An unsettled call
 * is a scheduling fault the parent must see; it never justifies restoring files.
 * @param events - child Session events recorded while the segment ran.
 * @returns the number of calls without a recorded result.
 */
function unsettledCallCount(events: readonly SessionEvent[]): number {
  const calls = new Set<string>()
  const results = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call') calls.add(String(event.data.callId))
    else if (event.type === 'tool/result') results.add(String(event.data.message.toolCallId))
  }
  let unsettled = 0
  for (const call of calls) if (!results.has(call)) unsettled += 1
  return unsettled
}

/**
 * Build the step message that asks for the reserved final report. It carries
 * the real remaining numbers, the required report fields, and the fact that the
 * tools are gone; it is injected at the next step boundary, so the child's own
 * history remains the input.
 */
function wrapUpMessage(reason: string, args: {
  readonly plan: SegmentPlan
  readonly monitor: SegmentRunMonitor
  readonly elapsedMs: number
}): UserMessage {
  const remainingRequests = Math.max(0, args.plan.requests.total - args.monitor.requests)
  const remainingTokens = Math.max(0, args.plan.tokens.total - args.monitor.tokens)
  const remainingMs = Math.max(0, args.plan.ms.total - args.elapsedMs)
  return createUserMessage({
    source: { kind: 'decision-wrap-up' },
    content: [{ type: 'text', text: wrapUpInstruction(reason, remainingRequests, remainingTokens, remainingMs) }],
  })
}

/**
 * The reserved final-report request the host appends to the child's own step.
 *
 * It reuses the child's existing conversation, states the numbers it really has
 * left, names the fields the parent needs, and says the tools are gone. It never
 * asks for work the run already finished and never summarizes on the child's
 * behalf. The remaining allowance is headroom for this report, not permission to
 * resume work: a token-triggered wrap-up can happen while several requests are
 * still unspent, and the model must answer the report now.
 */
function wrapUpInstruction(reason: string, requests: number, tokens: number, ms: number): string {
  return [
    `The host ended the work phase (${reason}). Every tool is now unavailable and the host rejects any tool call.`,
    `This is the final report request. You have ${String(requests)} model request${requests === 1 ? '' : 's'} left `
      + '(this one included), about ' + `${String(tokens)} tokens, and ${String(Math.round(ms / 1000))} seconds; `
      + 'that allowance is headroom for this report, not permission to continue work.',
    'Do not describe plans or guesses as completed work. Reply now with a short final report containing only what you already verified:',
    '1. Confirmed facts, with file paths, symbols, and line positions you actually saw.',
    '2. Changes you made, with each path and a one-line summary (say "none" when you made none).',
    '3. Checks you ran and their real results (say "none" when you ran none).',
    '4. What remains undone, and which conclusions you are unsure about.',
    '5. The next step you recommend.',
    'Your answer is delivered verbatim to the parent as this segment\'s result.',
  ].join('\n')
}

/**
 * Slice the parent Session to the current task run.
 *
 * A task run is one turn; evidence from an earlier turn belongs to a different
 * task and would mislead the executor. A Session with no turn boundary yet
 * keeps every event it has.
 * @param events - parent Session events, oldest first.
 * @returns the events of the newest turn, or all events when none opened.
 */
function currentTurnEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') return events.slice(index)
  }
  return events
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
    + (failed === 0 ? '' : `；失败 ${String(failed)} 个`)
}

/** Render the executor's delivery, naming the source it came from. */
function answerBlock(delivery: DecisionSegmentDelivery): string[] {
  if (delivery.answer === '') {
    return ['小模型交付文本：<空>（本次运行没有形成任何结论；不要把它当作已完成的工作）']
  }
  const suffix = delivery.answerTruncated ? '，已确定性截断并标记' : ''
  switch (delivery.answerSource) {
    case 'final':
      return [`小模型最终答复（原文${suffix}）：`, delivery.answer]
    case 'wrap-up':
      return [`小模型收尾报告（宿主在预算内预留的收尾请求，原文${suffix}）：`, delivery.answer]
    case 'last-message':
      return [`最后可见文本（宿主在收尾前停止，未形成最终结论${suffix}）：`, delivery.answer]
    case 'none':
      return ['小模型交付文本：<空>']
  }
}

/** Render the split work and report usage. */
function usageLine(settlement: DecisionSegmentSettlement): string {
  const phases = settlement.phases
  if (phases === undefined) {
    return `用量：${String(settlement.requests)} 请求 / ${String(settlement.tokens)} tokens（未区分收尾阶段）`
  }
  return `用量：工作阶段 ${String(phases.work.requests)} 请求 / ${String(phases.work.tokens)} tokens / `
    + `${String(Math.round(phases.work.durationMs / 1000))}s；收尾阶段 ${String(phases.wrapUp.requests)} 请求 / `
    + `${String(phases.wrapUp.tokens)} tokens / ${String(Math.round(phases.wrapUp.durationMs / 1000))}s`
}

/** Render whether the reserved report ran. */
function wrapUpLine(wrapUp: DecisionSegmentWrapUp | undefined): string {
  if (wrapUp === undefined || !wrapUp.entered) return '收尾：未触发（工作在额度内自行结束）'
  const reason = wrapUp.reason === undefined ? '' : `，原因 ${wrapUp.reason}`
  return wrapUp.completed
    ? `收尾：已进入${reason}，收尾报告已完成`
    : `收尾：已进入${reason}，但收尾请求没有形成最终答复`
}

/** Render what the handoff actually carried. */
function contextLine(context: DecisionSegmentSettlement['context']): string | undefined {
  if (context === undefined) return undefined
  const conversation = context.conversationIncluded === undefined
    ? ''
    : `；父对话 ${String(context.conversationIncluded)} 条`
  return `交接上下文：${String(context.chars)}/${String(context.limitChars)} 字符；父模型工具结果 `
    + `${String(context.toolsIncluded)}/${String(context.toolsAvailable)} 条；前段 cheap 交付 `
    + `${String(context.priorIncluded)} 条${conversation}${context.truncated ? '；已标记截断' : '；未截断'}`
}

/** Name where the executor's text came from, without upgrading it to a fact. */
function answerSourceLabel(source: DecisionSegmentDelivery['answerSource']): string {
  switch (source) {
    case 'final':
      return '执行者最终答复'
    case 'wrap-up':
      return '执行者收尾答复'
    case 'last-message':
      return '最后可见文本，并非最终结论'
    case 'none':
      return '无'
  }
}

/**
 * Model-facing hand-back of one shared-workspace continuation.
 *
 * Only recorded facts are stated: the stop the host applied, the changed paths,
 * the measured diff, the child's tool calls with bounded results, the delivered
 * text labeled as the executor's own statement, and whether the child was
 * quiesced. No outcome is classified and no quality is claimed.
 */
function continuationMessage(settlement: DecisionSegmentSettlement): string {
  const continuation = settlement.continuation
  const files = settlement.files.length === 0 ? '<无>' : settlement.files.join(', ')
  const stat = continuation?.diffStat === undefined
    ? ''
    : `（+${String(continuation.diffStat.insertions)} / −${String(continuation.diffStat.deletions)} 行）`
  const patch = continuation?.patchPath === undefined
    ? []
    : [`差异补丁（审计与恢复用）：${continuation.patchPath}`]
  const facts = continuation?.tools ?? []
  const tools = facts.length === 0
    ? ['工具调用与实际结果：无']
    : [
      `工具调用与实际结果（来自 cheap 子会话，最近 ${String(facts.length)} 条；结果为有界原文）：`,
      ...facts.flatMap((fact) => {
        const target = fact.target === undefined ? '' : ` ${fact.target}`
        const head = `- ${fact.name}${target} → ${fact.status}${fact.truncated ? '（结果已截断）' : ''}`
        const body = fact.result === ''
          ? []
          : fact.result.split('\n').slice(0, 12).map(line => `  ${line}`)
        return [head, ...body]
      }),
    ]
  const unsettled = continuation === undefined || continuation.unsettledCalls === 0
    ? []
    : [`未结算工具调用：${String(continuation.unsettledCalls)} 个（按调度故障记录，宿主未回滚现场）`]
  const quiesced = continuation?.quiesced === false
    ? ['在途写入：未能确认子会话已经停止；继续前请先核对上述文件']
    : ['在途写入：子会话已停止，父模型在它之后恢复']
  const answer = settlement.delivery.answer === ''
    ? ['执行者没有留下最终答复。']
    : [
      `执行者陈述（原文，未经验证；来源：${answerSourceLabel(settlement.delivery.answerSource)}）：`,
      settlement.delivery.answer,
      ...settlement.delivery.answerTruncated ? ['（已确定性截断并标记）'] : [],
    ]
  return [
    '执行者交回（cheap 段；宿主只记录事实，不判定正确性）',
    stopLine(settlement.stop),
    `改动文件：${files}${stat}`,
    ...patch,
    ...tools,
    '检查：由执行者在子会话中自行运行，真实结果见上方工具调用；宿主没有另行运行验收命令。',
    ...unsettled,
    ...quiesced,
    ...answer,
    '现场已保留，包括未完成、未通过或未经核对的修改。需要时读取上述文件的实际 diff，再决定保留、修改、撤销或继续。',
  ].join('\n')
}

/**
 * Model-facing settlement report; host observation and executor self-report
 * stay separate. The report always carries the stop reason, the delivered answer
 * with its source, the settled tool operations, the file and acceptance facts,
 * the work/report usage split, and what the parent needs to resume. A read-only
 * run with a real conclusion is delivered work, never "no progress"; an empty
 * answer never claims the investigation is in the text.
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
    : `\n产物（审计附件；正常继续工作不需要读取 child-events.jsonl）：${settlement.artifactDir}`
  const context = contextLine(settlement.context)
  const facts = [
    stopLine(settlement.stop),
    usageLine(settlement),
    wrapUpLine(settlement.wrapUp),
    ...context === undefined ? [] : [context],
    toolLine(settlement.delivery),
    `改动文件：${files}`,
    acceptance,
    ...answerBlock(settlement.delivery),
  ]
  const hasAnswer = settlement.delivery.answer !== ''
  const resumable = hasAnswer
    ? '这段的答复已经交给你；从它停下的地方继续，需要时只复查与结论直接相关的关键点。'
    : '这次没有可用的答复；从工具结算和文件事实继续，不要假设它已经完成调查。'
  switch (settlement.kind) {
    case 'verified':
      return [
        '委派结算：verified（有文件改动，公开检查通过，改动已保留）。',
        ...facts,
        '这段工作不要重复。你之前读过的这些文件已过期，编辑前重新读取。',
      ].join('\n') + artifact
    case 'partial_unverified':
      return [
        '委派结算：partial_unverified（有文件改动，改动已保留；未完成或未通过验证）。',
        ...facts,
        '先读取上述文件的实际 diff，再决定保留、修复还是撤销。不要假设这段已完成，也不要重复已经存在的改动。',
      ].join('\n') + artifact
    case 'read_only_completed':
      return [
        '委派结算：read_only_completed（没有文件改动，但形成了可核对的结论；没有文件改动不等于没有进展）。',
        ...facts,
        resumable,
      ].join('\n') + artifact
    case 'no_change':
      return [
        '委派结算：no_change（没有留下文件改动，也没有形成最终结论）。',
        ...facts,
        resumable,
      ].join('\n') + artifact
    case 'unsafe_or_unknown':
      return [
        '委派结算：unsafe_or_unknown（存在越界修改或未结算的工具调用，宿主已回滚到段起点）。',
        ...facts,
        '不要信任这段现场；现在由你自己完成这段工作。',
      ].join('\n') + artifact
    case 'continued_workspace':
      return continuationMessage(settlement)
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
  /** Exact execution context delivered to the child, when one was built. */
  readonly context?: { readonly text: string; readonly stats: HandoffStats } | undefined
}): {
  readonly dir: string
  readonly patchSha256?: string
  readonly patchPath?: string
  readonly diffStat?: { readonly files: number; readonly insertions: number; readonly deletions: number }
} {
  const dir = join(args.artifactDir, args.runId)
  try {
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(dir, 'before'), { recursive: true })
    mkdirSync(join(dir, 'after'), { recursive: true })
    writeFileSync(join(dir, 'request.json'), `${JSON.stringify(args.request, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'answer.txt'), `${args.delivery.answer}\n`, 'utf8')
    if (args.context !== undefined) {
      writeFileSync(join(dir, 'context.md'), `${args.context.text}\n`, 'utf8')
      writeFileSync(join(dir, 'context.json'), `${JSON.stringify(args.context.stats, null, 2)}\n`, 'utf8')
    }
    for (const change of args.changes) {
      const previous = args.before.get(change.path)
      if (previous !== undefined) writeTreeFile(dir, 'before', change.path, previous.content)
      if (change.after !== undefined) writeTreeFile(dir, 'after', change.path, change.after.content)
    }
    const sha256: string[] = []
    let patchPath: string | undefined
    let diffStat: { files: number; insertions: number; deletions: number } | undefined
    if (args.changes.length > 0) {
      const patch = buildNoIndexPatch(dir)
      patchPath = join(dir, 'patch.diff')
      writeFileSync(patchPath, patch)
      sha256.push(`${createHash('sha256').update(patch).digest('hex')}  patch.diff`)
      diffStat = measureDiff(dir, args.changes.length)
    }
    writeFileSync(join(dir, 'child-events.jsonl'), args.events.map(event => JSON.stringify(event)).join('\n'), 'utf8')
    writeFileSync(join(dir, 'settlement.json'), `${JSON.stringify(args.record, null, 2)}\n`, 'utf8')
    const files = ['request.json', 'answer.txt', 'child-events.jsonl', 'settlement.json',
      ...args.context === undefined ? [] : ['context.md', 'context.json']]
    for (const name of files) {
      sha256.push(`${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}  ${name}`)
    }
    writeFileSync(join(dir, 'SHA256SUMS'), `${sha256.join('\n')}\n`, 'utf8')
    const patchSha256 = args.changes.length === 0 ? undefined : sha256[0]?.split('  ')[0]
    return {
      dir,
      ...patchSha256 === undefined ? {} : { patchSha256 },
      ...patchPath === undefined ? {} : { patchPath },
      ...diffStat === undefined ? {} : { diffStat },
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

/**
 * Measure the retained change with the same before/after trees that produced
 * the patch, without touching the workspace index. A binary file contributes its
 * path but no line counts; an unmeasurable run returns undefined instead of an
 * invented number.
 */
function measureDiff(
  dir: string,
  files: number,
): { readonly files: number; readonly insertions: number; readonly deletions: number } | undefined {
  const proc = spawnSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
    'diff', '--no-index', '--numstat', 'before', 'after',
  ], { cwd: dir, maxBuffer: 16 * 1024 * 1024 })
  if (proc.status !== 0 && proc.status !== 1) return undefined
  let insertions = 0
  let deletions = 0
  for (const line of proc.stdout.toString('utf8').split('\n')) {
    const match = /^(\d+)\t(\d+)\t/u.exec(line)
    if (match === null) continue
    insertions += Number(match[1])
    deletions += Number(match[2])
  }
  return { files, insertions, deletions }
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
