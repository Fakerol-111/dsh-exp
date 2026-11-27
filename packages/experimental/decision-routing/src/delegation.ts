/** Host-side execution of one work-intent segment selected by Decision. */

import { exec } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { createDeveloperMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedDelegationConfig } from './config.ts'
import {
  buildSitePatch,
  describeFile,
  observeAttempt,
  renderRecoveryPack,
  siteIsSafe,
  type AttemptObservation,
  type ChainBudget,
  type SiteChange,
  type SiteFacts,
  type AttemptTermination,
} from './recovery.ts'
import type { CheckpointSettlement, SettlementBudgetConfig, SettlementCheckpoint, SettlementOutcome } from './settlement.ts'
import { changedSet, snapshot, type FileChange, type FileSnapshot } from './workspace.ts'
import type { DecisionCandidateConfig, DecisionDelegationOutcome, DecisionIntentClarity } from './types.ts'
import type { SessionSignals } from './signals.ts'

const runCommand = promisify(exec)

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'decision-delegation': { kind: 'decision-delegation' }
  }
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

/** One child activation's captured result. */interface ActivationOutcome {
  readonly output: readonly ContentBlock[]
  readonly stopReason: string
  readonly diagnostic?: string
}

/** What one execution attempt left the host able to observe. */
interface AttemptRecord {
  readonly attemptId: string
  readonly childId?: string
  readonly stopReason: string
  readonly failure?: string
  readonly waitMs: number
  readonly acceptance: { readonly command: string; readonly passed: boolean; readonly output: string }
  /** Whether the host ran the acceptance command for this attempt. */
  readonly acceptanceAttempted: boolean
  readonly passed: boolean
  readonly termination: AttemptTermination
  readonly observation: AttemptObservation
  /** Files this attempt changed, relative to the tree it started from. */
  readonly changes: readonly FileChange[]
  /** Files the logical task changed so far, relative to the segment's starting tree. */
  readonly chainChanges: readonly FileChange[]
  readonly output: readonly ContentBlock[]
  /** The subagent runtime refused to start this attempt. */
  readonly startFailed?: true
  /** Host settlement result, when the checkpoint mechanism was bound to this child. */
  readonly settlement?: SettlementOutcome
}

/** Declared segment text and the host-executed acceptance command. */
export interface WorkIntent {
  readonly text: string
  readonly acceptance: string
}

/** Facts one failed attempt submits to the Decision before a replacement may start. */
export interface RecoveryAsk {
  readonly session: Session
  readonly logicalTaskId: string
  readonly attempt: number
  readonly maxAttempts: number
  readonly option: DelegationOption
  readonly intent: WorkIntent
  readonly site: SiteFacts
  readonly budget: ChainBudget
  /** Parent step cancellation; an aborted ask returns no usable answer. */
  readonly signal: AbortSignal
}

/** What the Decision chose to do with one captured site. */
export interface RecoveryAskResult {
  /**
   * `delegate` starts one replacement session from the pack; `continue` returns
   * the work to the parent; `unavailable` records a host fault fallback.
   */
  readonly kind: 'delegate' | 'continue' | 'unavailable'
  readonly decisionId?: string
  readonly reason?: string
}

/**
 * Ask the native Decision whether one captured site is worth continuing in a
 * new child session. The service supplies this port because it owns the
 * Decision client; the delegation controller never decides by itself.
 */
export interface RecoveryPort {
  ask(input: RecoveryAsk): Promise<RecoveryAskResult>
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
  private readonly disposedAgents = new WeakSet<Agent>()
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

  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedDelegationConfig,
    private readonly settlement?: CheckpointSettlement,
  ) {
    ctx.on('agent/disposed', ({ agent }) => { this.disposedAgents.add(agent) })
    ctx.on('session/event', (session, event) => {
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
   * Suspend the parent step until the selected segment has finished and passed acceptance.
   *
   * One logical task owns the goal, the starting tree, the acceptance command,
   * and the total budget. Execution attempts inside it are replaceable: when an
   * attempt ends unverified and the host can account for its side effects, the
   * captured site may be handed to one new child session instead of rolling the
   * whole segment back. Without a recovery policy, or without a `recoveryPort`,
   * the behavior is the single-attempt rollback it always was.
   * @param agent - parent Agent whose step is suspended.
   * @param option - the selected candidate.
   * @param decisionId - native Decision id recorded in the audit line.
   * @param turn - parent turn the segment belongs to.
   * @param step - parent step the segment belongs to.
   * @param signal - cancels the wait and disposes the child.
   * @param intentClarity - the Decision's classification of the declared intent.
   * @param intentText - assistant text that declared the work intent.
   * @param changedFiles - paths already changed before this segment started.
   * @param deliver - queue one notice or return the settlement inside the calling tool.
   * @param recoveryPort - native Decision port; absent keeps single-attempt behavior.
   * @returns the outcome the parent records for this step.
   */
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
    recoveryPort?: RecoveryPort,
  ): Promise<DecisionDelegationOutcome & { readonly notice?: string }> {
    const session = agent.session
    const intent = parseWorkIntent(intentText)
    if (intent === undefined) return this.blocked(option, 'work_intent_or_acceptance_missing')
    if ((this.budgets.get(session) ?? 0) >= this.config.maxPerTask) return this.blocked(option, 'delegation_budget_exhausted')
    const runtime = this.subagents()
    if (runtime === undefined) return this.blocked(option, 'subagent_runtime_unavailable')

    const cwd = resolve(session.header.cwd ?? process.cwd())
    const before = snapshot(cwd)
    const logicalTaskId = `lt-${randomUUID()}`
    const policy = this.config.recovery
    const chainStarted = performance.now()
    // One logical task spends one delegation of the per-task quota; a
    // replacement attempt is part of that task, not a second delegation.
    this.budgets.set(session, (this.budgets.get(session) ?? 0) + 1)

    const attempts: AttemptRecord[] = []
    let prompt: string | undefined
    let site: SiteFacts | undefined
    let passed = false
    let failure: string | undefined
    // A delegated chain walks the configured checkpoint sequence one attempt at
    // a time. Without a sequence every attempt owns the single configured
    // checkpoint, and passing it completes the segment as before.
    const plan = this.settlement?.active === true
      ? this.settlement.sequence ?? (this.settlement.checkpoint === undefined ? undefined : [this.settlement.checkpoint])
      : undefined
    while (true) {
      const attemptNumber = attempts.length + 1
      const checkpoint = plan === undefined ? undefined : plan[attemptNumber - 1] ?? plan.at(-1)
      const attemptBefore = snapshot(cwd)
      const outcome = await this.runAttempt({
        runtime,
        agent,
        option,
        cwd,
        prompt: prompt ?? buildBrief(intent, cwd, changedFiles, this.config.editLimit),
        acceptance: intent.acceptance,
        attemptBefore,
        before,
        timeoutMs: Math.min(
          this.config.timeoutMs,
          Math.max(1, policy.totalTimeoutMs - Math.round(performance.now() - chainStarted)),
        ),
        signal,
        decisionId,
        turn,
        step,
        logicalTaskId,
        attemptNumber,
        ...checkpoint === undefined ? {} : { checkpoint },
        settlementBudget: {
          ...policy.totalTokenBudget === undefined ? {} : { totalTokens: policy.totalTokenBudget },
          totalMs: policy.totalTimeoutMs,
          spentTokens: attempts.reduce((sum, attempt) => sum
            + attempt.observation.usage.totalTokens
            + (attempt.observation.usage.failedTokens ?? 0), 0),
          spentRequests: attempts.reduce((sum, attempt) => sum + attempt.observation.usage.requests, 0),
          spentMs: Math.round(performance.now() - chainStarted),
        },
        ...intentClarity === undefined ? {} : { intentClarity },
      })
      attempts.push(outcome)
      if (outcome.startFailed === true) {
        this.budgets.set(session, Math.max(0, (this.budgets.get(session) ?? 1) - 1))
        this.audit({ kind: 'delegation/blocked', decisionId, turn, step, candidateId: option.candidate.id, reason: outcome.failure ?? 'start_failed' })
        return this.blocked(option, 'delegation_start_failed')
      }
      // A verified checkpoint completes the segment only when it is the last
      // one the plan names; otherwise the chain continues into the next one.
      const lastCheckpoint = plan === undefined || attemptNumber >= plan.length
      if (outcome.settlement?.verified === true && lastCheckpoint) {
        passed = true
        break
      }
      if (outcome.passed && plan === undefined) {
        passed = true
        break
      }
      const captured = this.captureSite({
        cwd, before, intent, logicalTaskId, outcome, attemptNumber, turn, step, decisionId,
      })
      site = captured
      const spentTokens = attempts.reduce((sum, attempt) => sum
        + attempt.observation.usage.totalTokens
        + (attempt.observation.usage.failedTokens ?? 0), 0)
      const requests = attempts.reduce((sum, attempt) => sum + attempt.observation.usage.requests, 0)
      const budget: ChainBudget = {
        attempt: attemptNumber,
        maxAttempts: policy.maxAttempts,
        spentTokens,
        totalTokenBudget: policy.totalTokenBudget,
        spentMs: Math.round(performance.now() - chainStarted),
        totalTimeoutMs: policy.totalTimeoutMs,
        requests,
        responses: attempts.reduce((sum, attempt) => sum + attempt.observation.usage.responses, 0),
        failedRequests: attempts.reduce((sum, attempt) => sum + attempt.observation.usage.failedRequests, 0),
        failedUsageUnknown: attempts.some(attempt => attempt.observation.usage.failedUsageUnknown),
      }
      // The site and the pack it implies are evidence in their own right: they
      // are archived before any refusal, so a declined or failed recovery is
      // still reproducible from the same facts the Decision saw.
      const pack = renderRecoveryPack(captured, budget, this.config.editLimit === undefined ? {} : { editLimit: this.config.editLimit })
      this.writePack(captured, pack, logicalTaskId, attemptNumber)
      const refusal = this.recoveryRefusal({
        enabled: recoveryPort !== undefined && policy.enabled,
        outcome, budget, signal, chainStarted,
      })
      if (refusal !== undefined) {
        failure = refusal
        this.audit({
          kind: 'recovery/refused', decisionId, turn, step, logicalTaskId,
          logicalTaskAttempt: attemptNumber, reason: refusal,
        })
        break
      }
      if (recoveryPort === undefined) {
        failure = 'recovery_disabled'
        break
      }
      const answer = await recoveryPort.ask({
        session, logicalTaskId, attempt: attemptNumber, maxAttempts: policy.maxAttempts,
        option, intent, site: captured, budget, signal,
      })
      this.audit({
        kind: 'recovery/decision', decisionId: answer.decisionId, turn, step, logicalTaskId,
        logicalTaskAttempt: attemptNumber, choice: answer.kind,
        ...answer.reason === undefined ? {} : { reason: answer.reason },
      })
      if (answer.kind !== 'delegate') {
        failure = answer.kind === 'unavailable' ? `decision_unavailable:${answer.reason ?? 'unknown'}` : 'decision_continue'
        break
      }
      prompt = pack
      this.audit({
        kind: 'recovery/start', decisionId: answer.decisionId, turn, step, logicalTaskId,
        logicalTaskAttempt: attemptNumber + 1, patchSha256: captured.patchSha256,
      })
    }

    const last = attempts.at(-1)
    if (last === undefined) return this.blocked(option, 'delegation_start_failed')
    const elapsedMs = Math.max(0, Math.round(performance.now() - chainStarted))
    const finalChanges = changedSet(before, snapshot(cwd))
    if (!passed) rollback(cwd, before, finalChanges)
    const files = passed ? finalChanges.map(change => change.path) : []
    const message = passed
      ? chainCompletionMessage(intent.acceptance, attempts, finalChanges)
        + (last.settlement?.verified === true && last.settlement.verifiedAt === 'runtime_boundary'
          ? `\n宿主在检查点 \`${last.settlement.checkpoint.id}\` 通过后停止了小模型执行者（受控完成，不是模型自然结束）。`
          : '')
      : chainFailureMessage(intent.acceptance, attempts, failure ?? 'chain_failed', last.acceptance.output)
    if (deliver === 'notice' && !this.disposedAgents.has(agent)) {
      this.queueNotice(session, {
        turn,
        step,
        agent,
        message: createDeveloperMessage({ source: { kind: 'decision-delegation' }, content: [{ type: 'text', text: message }] }),
      })
    }
    this.audit({
      kind: passed ? 'delegation/completed' : 'delegation/failed',
      decisionId, turn, step, candidateId: option.candidate.id, logicalTaskId,
      parentAgentId: agent.id, parentSessionId: session.id,
      attempts: attempts.map(attempt => ({
        attemptId: attempt.attemptId,
        childId: attempt.childId ?? 'unknown',
        stopReason: attempt.stopReason,
        passed: attempt.passed,
        acceptanceAttempted: attempt.acceptanceAttempted,
        tokens: attempt.observation.usage.totalTokens,
        requests: attempt.observation.usage.requests,
        waitMs: attempt.waitMs,
        termination: attempt.termination,
        ...attempt.settlement === undefined ? {} : {
          hostStopReason: attempt.settlement.hostStopReason,
          modelStopReason: attempt.settlement.modelStopReason ?? attempt.stopReason,
          verifiedAt: attempt.settlement.verifiedAt,
          settlementChecks: attempt.settlement.checks.length,
          settlementCacheHits: attempt.settlement.cacheHits,
          settlementPatchSha256: attempt.settlement.patchSha256,
        },
        ...attempt.failure === undefined ? {} : { failure: attempt.failure },
      })),
      sitePatchSha256: site?.patchSha256,
      waitMs: elapsedMs,
      files,
      acceptance: passed,
      acceptanceAttempted: last.acceptanceAttempted,
      ...passed ? {} : { reason: failure },
    })
    return {
      status: 'completed', candidateId: option.candidate.id,
      provider: option.candidate.provider, model: option.candidate.model, waitMs: elapsedMs,
      ...passed ? {} : { reason: 'delegated_segment_failed' },
      ...deliver === 'inline' ? { notice: message } : {},
    }
  }

  /**
   * Run one execution attempt in its own child session and settle it.
   *
   * The host holds the parent request throughout. The child is disposed before
   * the host reads the workspace unless it ended by itself, so one writer at a
   * time is guaranteed and the snapshot the host takes is the site a
   * replacement would inherit.
   */
  private async runAttempt(args: {
    readonly runtime: SubagentRuntimePort
    readonly agent: Agent
    readonly option: DelegationOption
    readonly cwd: string
    readonly prompt: string
    readonly acceptance: string
    readonly attemptBefore: FileSnapshot
    readonly before: FileSnapshot
    readonly timeoutMs: number
    readonly signal: AbortSignal
    readonly decisionId: string
    readonly turn: number
    readonly step: number
    readonly logicalTaskId: string
    readonly attemptNumber: number
    /** Checkpoint this attempt is responsible for; absent uses the configured default. */
    readonly checkpoint?: SettlementCheckpoint
    readonly settlementBudget?: SettlementBudgetConfig
    readonly intentClarity?: DecisionIntentClarity
  }): Promise<AttemptRecord> {
    const started = performance.now()
    const childController = new AbortController()
    const onParentAbort = (): void => { childController.abort() }
    args.signal.addEventListener('abort', onParentAbort, { once: true })
    // A reserved id lets the host follow this exact child's committed events,
    // and lets the tool-schema rejection limit stop it before it spends the
    // segment's remaining budget on repeated malformed calls.
    const childId = brandString<SessionId>(randomUUID())
    const argumentLimit = this.config.maxToolArgumentErrors
    const argumentStop = argumentLimit === undefined ? undefined : Promise.withResolvers<'tool_argument_errors'>()
    let stopWatching: (() => void) | undefined
    if (argumentLimit !== undefined && argumentStop !== undefined) {
      let errors = 0
      stopWatching = this.ctx.on('session/event', (child, event) => {
        if (child.id !== childId || event.type !== 'tool/result'
          || event.data.error?.name !== 'ToolArgsError' || event.data.error.code !== 'INVALID_ARGS') return
        if (++errors >= argumentLimit) argumentStop.resolve('tool_argument_errors')
      })
    }
    let activation: Awaited<ReturnType<SubagentRuntimePort['startActivation']>>
    // The reserved id is known before the child exists, so the settlement
    // binding is in place before the child proposes its first step.
    this.settlement?.bind({
      sessionId: childId,
      ...args.checkpoint === undefined ? {} : { checkpoint: args.checkpoint },
      ...args.settlementBudget === undefined ? {} : { budget: args.settlementBudget },
      ...this.config.recovery.artifactDir === undefined
        ? {}
        : { artifactDir: join(this.config.recovery.artifactDir, args.logicalTaskId, 'settlement') },
      label: `${args.logicalTaskId} attempt ${args.attemptNumber}`,
    })
    try {
      activation = await args.runtime.startActivation({
        provider: this.config.provider,
        label: 'decision-work-segment',
        childId,
        prompt: [{ type: 'text', text: args.prompt }],
        parent: args.agent,
        signal: childController.signal,
        agentOptions: selectionOf(args.option.candidate),
        cwd: args.cwd,
        maxDepth: 1,
        delivery: 'caller',
        privateFromParent: true,
      })
    } catch (error: unknown) {
      stopWatching?.()
      args.signal.removeEventListener('abort', onParentAbort)
      return {
        attemptId: `at-${randomUUID()}`, stopReason: 'start_failed', failure: messageOf(error),
        waitMs: Math.max(0, Math.round(performance.now() - started)),
        acceptance: { command: args.acceptance, passed: false, output: '' },
        passed: false, acceptanceAttempted: false, termination: 'error', observation: observeAttempt(undefined),
        changes: [], chainChanges: [], output: [], startFailed: true,
      }
    }
    this.audit({
      kind: 'delegation/start',
      decisionId: args.decisionId,
      turn: args.turn,
      step: args.step,
      candidateId: args.option.candidate.id,
      logicalTaskId: args.logicalTaskId,
      logicalTaskAttempt: args.attemptNumber,
      parentAgentId: args.agent.id,
      parentSessionId: args.agent.session.id,
      childSessionId: activation.childId,
      ...this.config.editLimit === undefined ? {} : { editLimit: this.config.editLimit },
      ...args.intentClarity === undefined ? {} : { intentClarity: args.intentClarity },
    })
    const observer = new ChildObserver(this.ctx, activation.childId)
    observer.start()
    let timeout: NodeJS.Timeout | undefined
    let interruptReason: 'timeout' | 'cancelled' | 'tool_argument_errors' | undefined
    const interrupt = new Promise<'timeout' | 'cancelled' | 'tool_argument_errors'>((resolveInterrupt) => {
      timeout = setTimeout(() => { resolveInterrupt('timeout') }, args.timeoutMs)
      childController.signal.addEventListener('abort', () => { resolveInterrupt('cancelled') }, { once: true })
      if (childController.signal.aborted) resolveInterrupt('cancelled')
    })
    let result: ActivationOutcome | undefined
    let failure: string | undefined
    try {
      const settled = await Promise.race([
        activation.result.then(value => ({ kind: 'result' as const, value }), (error: unknown) => ({ kind: 'error' as const, error })),
        interrupt.then(reason => ({ kind: reason })),
        ...argumentStop === undefined ? [] : [argumentStop.promise.then(reason => ({ kind: reason }))],
      ])
      if (settled.kind === 'result') result = settled.value
      else if (settled.kind === 'error') failure = messageOf(settled.error)
      else {
        interruptReason = settled.kind
        failure = settled.kind === 'timeout' ? '小模型执行超时'
          : settled.kind === 'tool_argument_errors' ? 'tool_argument_error_limit: repeated schema-rejected tool calls'
            : '父请求已取消'
      }
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      args.signal.removeEventListener('abort', onParentAbort)
      stopWatching?.()
    }
    if (failure !== undefined || result?.stopReason !== 'completed') {
      try { await activation.dispose() } catch (error: unknown) { failure = `${failure ?? result?.stopReason}: ${messageOf(error)}` }
    }
    const events = observer.stop()
    const observation = observeAttempt(events)
    const after = snapshot(args.cwd)
    const changes = changedSet(args.attemptBefore, after)
    const chainChanges = changedSet(args.before, after)
    // Host settlement is the only evidence that the checkpoint passed. When
    // the executor ended on its own without one, a single post-session check
    // can still prove the final tree; the outcome records which one it was.
    let settlement = this.settlement?.outcome(activation.childId)
    if (settlement !== undefined && !settlement.settled
      && failure === undefined && result?.stopReason === 'completed') {
      settlement = await this.settlement?.verifyAfterSession(activation.childId) ?? settlement
    }
    let acceptance = { command: args.acceptance, passed: false, output: failure ?? result?.diagnostic ?? `子 Agent 结束状态：${result?.stopReason ?? 'unknown'}` }
    let passed = false
    let acceptanceAttempted = false
    if (settlement?.verified === true) {
      acceptanceAttempted = true
      passed = true
      acceptance = {
        command: settlement.checkpoint.command,
        passed: true,
        output: `host settlement verified ${settlement.checkpoint.id} (${settlement.verifiedAt ?? 'unknown'})`,
      }
    } else if (failure === undefined && result?.stopReason === 'completed') {
      acceptanceAttempted = true
      const checked = await runAcceptance(args.acceptance, args.cwd, this.config.acceptanceTimeoutMs)
      acceptance = { command: args.acceptance, passed: checked.passed, output: checked.output }
      passed = checked.passed
    }
    const stopReason = result?.stopReason ?? 'unknown'
    const termination: AttemptTermination = settlement?.verified === true
      ? (settlement.verifiedAt === 'post_session' ? 'verified_after_session' : 'checkpoint_settled')
      : interruptReason === 'timeout'
        ? 'timeout'
        : interruptReason === 'cancelled'
          ? 'cancelled'
          : interruptReason === 'tool_argument_errors'
            ? 'error'
            : stopReason === 'MALFORMED_RESPONSE'
              ? 'malformed_response'
              : stopReason === 'completed'
                ? 'verification_failed'
                : 'error'
    return {
      attemptId: `at-${randomUUID()}`,
      childId: activation.childId,
      stopReason,
      ...failure === undefined ? {} : { failure },
      waitMs: Math.max(0, Math.round(performance.now() - started)),
      acceptance,
      acceptanceAttempted,
      passed,
      termination,
      observation,
      changes,
      chainChanges,
      output: result?.output ?? [],
      ...settlement === undefined ? {} : { settlement },
    }
  }

  /** Build, archive, and audit the site one unverified attempt left on disk. */
  private captureSite(args: {
    readonly cwd: string
    readonly before: FileSnapshot
    readonly intent: WorkIntent
    readonly logicalTaskId: string
    readonly outcome: AttemptRecord
    readonly attemptNumber: number
    readonly turn: number
    readonly step: number
    readonly decisionId: string
  }): SiteFacts {
    const changes: SiteChange[] = args.outcome.chainChanges.map(change => ({
      path: change.path,
      before: change.before === undefined ? undefined : change.before.content.toString('utf8'),
      after: change.after === undefined ? undefined : change.after.content.toString('utf8'),
    }))
    const { patch, sha256 } = buildSitePatch(changes)
    const files = changes.map(change => describeFile(change.path, change.before, change.after))
    const patchPath = this.archivePatch(args.logicalTaskId, args.outcome, patch)
    const changed = files.map(file => file.path)
    const site: SiteFacts = {
      logicalTaskId: args.logicalTaskId,
      attemptId: args.outcome.attemptId,
      attempt: args.attemptNumber,
      ...args.outcome.childId === undefined ? {} : { childId: args.outcome.childId },
      termination: args.outcome.termination,
      stopReason: args.outcome.stopReason,
      tools: args.outcome.observation.tools,
      unpaired: args.outcome.observation.unpaired,
      backgroundJobs: args.outcome.observation.backgroundJobs,
      usage: args.outcome.observation.usage,
      files,
      patch,
      patchSha256: sha256,
      ...patchPath === undefined ? {} : { patchPath },
      acceptance: {
        command: args.outcome.acceptance.command,
        attempted: args.outcome.acceptanceAttempted,
        passed: args.outcome.acceptance.passed,
        output: args.outcome.acceptance.output.slice(-800),
      },
      verified: args.outcome.settlement?.verified === true
        ? [`checkpoint ${args.outcome.settlement.checkpoint.id} (host-verified ${args.outcome.settlement.verifiedAt ?? 'unknown'})`]
        : args.outcome.acceptance.passed ? [`acceptance ${args.outcome.acceptance.command}`] : [],
      unverified: changed.slice(0, 8),
      remaining: [args.intent.text, `acceptance: ${args.intent.acceptance}`],
      finalText: args.outcome.observation.finalText,
      ...args.outcome.settlement === undefined ? {} : {
        settlement: {
          checkpoint: args.outcome.settlement.checkpoint.id,
          verified: args.outcome.settlement.verified,
          ...args.outcome.settlement.verifiedAt === undefined ? {} : { verifiedAt: args.outcome.settlement.verifiedAt },
          hostStopReason: args.outcome.settlement.hostStopReason,
          ...args.outcome.settlement.modelStopReason === undefined ? {} : { modelStopReason: args.outcome.settlement.modelStopReason },
          runs: args.outcome.settlement.runs,
          cacheHits: args.outcome.settlement.cacheHits,
          ...args.outcome.settlement.patchSha256 === undefined ? {} : { patchSha256: args.outcome.settlement.patchSha256 },
        },
      },
    }
    this.audit({
      kind: 'recovery/site', decisionId: args.decisionId, turn: args.turn, step: args.step,
      logicalTaskId: args.logicalTaskId, attemptId: site.attemptId, childId: site.childId,
      termination: site.termination, stopReason: site.stopReason,
      patchSha256: sha256, patchBytes: patch.length,
      files: files.map(file => file.path), toolCalls: site.tools.length,
      toolErrors: site.tools.filter(tool => tool.status === 'error').length,
      unpaired: site.unpaired, backgroundJobs: site.backgroundJobs,
      tokens: site.usage.totalTokens + (site.usage.failedTokens ?? 0),
      tokensFromResponses: site.usage.totalTokens,
      ...site.usage.failedTokens === undefined ? {} : { tokensFromFailedRequests: site.usage.failedTokens },
      ...site.usage.failedUsageUnknown ? { failedUsageUnknown: true } : {},
      requests: site.usage.requests,
      responses: site.usage.responses,
      failedRequests: site.usage.failedRequests,
      acceptance: site.acceptance.passed,
      acceptanceAttempted: site.acceptance.attempted,
      acceptanceState: site.acceptance.attempted ? (site.acceptance.passed ? 'passed' : 'failed') : 'not_executed',
    })
    return site
  }

  /** Whether one captured site may not be continued, and why. */
  private recoveryRefusal(args: {
    readonly enabled: boolean
    readonly outcome: AttemptRecord
    readonly budget: ChainBudget
    readonly signal: AbortSignal
    readonly chainStarted: number
  }): string | undefined {
    if (!args.enabled) return 'recovery_disabled'
    if (args.outcome.startFailed === true) return 'attempt_start_failed'
    if (args.signal.aborted) return 'parent_cancelled'
    if (args.budget.attempt >= args.budget.maxAttempts) return 'attempts_exhausted'
    if (performance.now() - args.chainStarted >= args.budget.totalTimeoutMs) return 'chain_timeout'
    const safety = siteIsSafe(args.outcome.observation)
    if (!safety.safe) return safety.reason
    if (args.budget.totalTokenBudget !== undefined) {
      if (!args.outcome.observation.available) return 'usage_unknown'
      if (args.budget.spentTokens >= args.budget.totalTokenBudget) return 'token_budget_exhausted'
    }
    return undefined
  }

  /** Archive one site patch under the configured artifact directory. */
  private archivePatch(logicalTaskId: string, outcome: AttemptRecord, patch: string): string | undefined {
    const root = this.config.recovery.artifactDir
    if (root === undefined) return undefined
    try {
      const dir = join(root, logicalTaskId)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `attempt-${outcome.attemptId}.patch`)
      writeFileSync(path, patch)
      return path
    } catch {
      return undefined
    }
  }

  /** Archive the exact recovery pack one replacement session received. */
  private writePack(site: SiteFacts, pack: string, logicalTaskId: string, attempt: number): void {
    const root = this.config.recovery.artifactDir
    if (root === undefined) return
    try {
      const dir = join(root, logicalTaskId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `attempt-${attempt}-pack.txt`), pack)
      writeFileSync(join(dir, `attempt-${attempt}-site.json`), JSON.stringify(site, null, 2))
    } catch {
      // Archiving never changes execution.
    }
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
 * Parse the first declared segment with a concrete acceptance command.
 * @param text - assistant declaration or an explicit tool's assembled brief.
 * @returns the segment and command, or undefined when either is missing.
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

function buildBrief(
  intent: WorkIntent,
  cwd: string,
  changedFiles: readonly string[],
  editLimit?: number,
): string {
  return [
    'Complete exactly the declared work-intent segment below. You are running as a private one-shot worker; the parent is suspended and will resume after host verification.',
    '',
    intent.text,
    '',
    `Repository path: ${cwd}`,
    `Already changed files: ${changedFiles.length === 0 ? '(none reported)' : changedFiles.join(', ')}`,
    `Acceptance command: ${intent.acceptance}`,
    ...editLimit === undefined ? [] : [editLimitLine(editLimit)],
    'Work directly in this repository path. Do not use parent history or contact other agents. Do not modify files unrelated to this intent. Do not use the network: no curl, wget, pip download, and no fetching upstream patches, tests, or issues; solve the segment from this repository only. Report each changed path with a concise 1-2 line summary, then report the acceptance command and its result.',
  ].join('\n')
}

/** The one-call size rule a worker brief and a recovery pack both state. */
export function editLimitLine(editLimit: number): string {
  return `Keep every edit or write call small: each string field (old_string, new_string, content) may carry at most ${editLimit} characters. `
    + 'Split a larger change into several sequential calls, each small enough to finish.'
}

function selectionOf(candidate: DecisionCandidateConfig): ModelSelection {
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...candidate.effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(candidate.effort) },
  }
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

/**
 * Report one logical task that only its replacement attempt completed. The
 * parent learns that a second session ran, what the first attempt ended with,
 * and that the delivered changes are the chain's, so it does not redo them.
 */
function chainCompletionMessage(
  command: string,
  attempts: readonly AttemptRecord[],
  changes: readonly { path: string; before: FileState | undefined; after: FileState | undefined }[],
): string {
  const last = attempts.at(-1)
  if (attempts.length === 1 && last !== undefined) return completionMessage(command, changes, last.output)
  const first = attempts[0]
  if (first === undefined) return completionMessage(command, changes, [])
  const details = changes.length === 0
    ? '<无文件变更>'
    : changes.map(change => `${change.path}：${change.before === undefined ? '新增' : change.after === undefined ? '删除' : '修改'}文件（现场由后继小模型会话完成）`).join('\n')
  return [
    '你声明的那段工作已经完成，但不是在第一次尝试里完成的。',
    `第 1 次小模型尝试结束于 ${first.stopReason}${first.failure === undefined ? '' : `（${first.failure}）`}；宿主保留了它已落盘的现场，并启动了一个新的小模型会话继续。`,
    `共 ${attempts.length} 次尝试，最后一次通过验收。`,
    `改动文件：${changes.map(change => change.path).join(', ') || '<无>'}`,
    `验收：${command} → 通过`,
    `每个文件的改动要点：\n${details}`,
    '这段工作不要重复。你之前读过的这些文件内容已经过期，编辑前重新读取。',
  ].join('\n')
}

function failureMessage(command: string, changes: readonly { path: string }[], output: string, attempted: boolean): string {
  const paths = changes.map(change => change.path).join(', ') || '<无>'
  return [
    `你声明的那段工作没有做成，已回滚本次改动（${paths}）。`,
    `验收：${command} → ${attempted ? '未通过' : '未执行'} + ${output.slice(-800) || '<无输出>'}`,
    '现在由你自己来完成这段工作。',
  ].join('\n')
}

/**
 * Report a logical task whose whole chain failed. Every attempt's site is
 * rolled back and archived, so the parent must do the work from its own start.
 */
function chainFailureMessage(
  command: string,
  attempts: readonly AttemptRecord[],
  reason: string,
  output: string,
): string {
  const lastAttempt = attempts.at(-1)
  if (attempts.length === 1 && lastAttempt !== undefined) {
    return failureMessage(command, lastAttempt.changes, output, lastAttempt.acceptanceAttempted)
  }
  const history = attempts
    .map((attempt, index) => `第 ${index + 1} 次 ${attempt.stopReason}${attempt.failure === undefined ? '' : `（${attempt.failure}）`}`)
    .join('；')
  return [
    `你声明的那段工作没有做成，已回滚整条恢复链（${lastAttempt?.chainChanges.map(change => change.path).join(', ') || '<无>'}）。`,
    `共 ${attempts.length} 次尝试：${history}。停止原因：${reason}。`,
    `验收：${command} → 未通过 + ${output.slice(-800) || '<无输出>'}`,
    '现场已归档；现在由你自己来完成这段工作。',
  ].join('\n')
}

/**
 * Capture a child Session while it is live, because disposal removes it from
 * the store and its committed events are the only host-side record of which
 * tool calls actually ran.
 */
class ChildObserver {
  private session: Session | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly ctx: Context, private readonly childId: string) {}

  /** Begin polling; the first read happens before the child can finish. */
  start(): void {
    this.poll()
    this.timer = setInterval(() => { this.poll() }, 200)
    this.timer.unref()
  }

  /** Stop polling and return the child's committed events, when it was seen. */
  stop(): readonly SessionEvent[] | undefined {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.poll()
    const session = this.session
    if (session === undefined) return undefined
    // oxlint-disable-next-line typescript/no-deprecated -- the child's own committed events are the host's only record
    return session.snapshotEvents()
  }

  private poll(): void {
    if (this.session !== undefined) return
    const value: unknown = this.ctx.get('sessions')
    if (value === null || typeof value !== 'object') return
    const store = value as { readonly get?: (id: string) => Session | undefined }
    if (typeof store.get !== 'function') return
    this.session = store.get(this.childId)
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
