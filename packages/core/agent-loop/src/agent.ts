/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  ModelSelection,
  ModelSelectionProjectionState,
  InboxTarget,
  InboxState,
  PreStepDecision,
  RequestErrorAction,
  StepAdmissionLease,
  StepAdmissionUpdate,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, LlmCallConfig, Message, PreparedLlmCall } from '@deepseek-ai/dsh-llm'
import {
  INVALID_TOOL_ARGUMENTS_CODE,
  LlmError,
  MODEL_REQUEST_RECOVERY_SOURCE,
  boundContextSummary,
  createAssistantMessage,
  createDeveloperMessage,
  createUserMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals, ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { renderContextSections, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { ToolActivationError, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { ReactLoopInbox } from './inbox.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import { SystemPromptProjection } from './runtime-context.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxState
}

/** Bound on provider detail quoted back in a recovery notice. */
const RECOVERY_DETAIL_MAX_CHARS = 300

/**
 * Model-facing correction for a response the loop could not turn into tool
 * calls. It names the cause, states that nothing ran, and asks for a complete
 * regeneration; splitting the work is a suggestion, not a rewritten call.
 * @param reason - which model-output defect dropped the calls.
 * @param detail - provider or adapter detail quoted for diagnosis.
 * @returns the exact user-message text the next request carries.
 */
function toolCallRecoveryNotice(
  reason: 'invalid-tool-arguments' | 'truncated-tool-calls',
  detail: string,
): string {
  if (reason === 'invalid-tool-arguments') {
    const quoted = detail.trim() === '' ? '' : ` (${detail.slice(0, RECOVERY_DETAIL_MAX_CHARS)})`
    return [
      `Host correction: your previous response was not used because its tool-call arguments were not valid JSON${quoted}. No tool from that response ran, and no file changed.`,
      'Re-issue the complete call with valid JSON arguments. If one argument is long, split the work into smaller calls.',
    ].join('\n')
  }
  return [
    'Host correction: your previous response was cut off by the model output limit, so its incomplete tool calls were dropped. No tool ran, and no file changed.',
    'Re-issue the complete call with smaller arguments. For a long file, use several smaller write or edit calls instead of one.',
  ].join('\n')
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

/** A request config resolved for a step and the adapter bound for it. */
interface PreparedRequest {
  readonly config: LlmCallConfig
  readonly preparedCall?: PreparedLlmCall
}

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
    selection: Readonly<ModelSelection>
    /** Admission shared by the step's declarations and dispatch; the turn disposes it after the step. */
    toolSet: ResolvedToolSet
    /**
     * Request resolved for a selection that differs from the step's baseline.
     * Its config already ran through `agent/request` and its adapter is bound,
     * so the first attempt dispatches it without re-preparing.
     */
    request?: PreparedRequest
  }

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/** Compare the complete route identity a step fixes. */
function sameRoute(left: Readonly<ModelSelection>, right: Readonly<ModelSelection>): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/**
 * Settle one preparation when its admission budget may abort first. A result
 * that arrives after the abort is absorbed: it was never dispatched, so a late
 * adapter completion must not surface or replace the timeout path.
 */
function settleWithinBudget<T>(work: Promise<T>, budget: AbortSignal): Promise<T> {
  if (budget.aborted) {
    void work.then(() => {}, () => {})
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the budget's abort reason.
    return Promise.reject(budget.reason)
  }
  return new Promise<T>((resolve, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the budget's abort reason.
    const onAbort = (): void => {
      void work.then(() => {}, () => {})
      reject(budget.reason)
    }
    budget.addEventListener('abort', onAbort, { once: true })
    void work.then(
      (value) => {
        budget.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        budget.removeEventListener('abort', onAbort)
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Adapter rejections may carry non-Error values.
        reject(error)
      },
    )
  })
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  private readonly systemPrompt: SystemPromptProjection
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
    this.systemPrompt = new SystemPromptProjection(session)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    const claimed = this.inbox.claim(target, position.turn)
    const baseline = this.model.current()
    if (baseline === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
    }
    const proposed = await this.dispatch.waterfall(
      'agent/resolve-step-model', { messages: claimed, ...position, signal, modelSelection: baseline },
      () => Promise.resolve(baseline),
    )
    signal.throwIfAborted()
    // A changed route binds and proves its adapter before tools, prompt, or
    // step admission commit anything; a target that cannot prepare asks its
    // resolver for a safe fallback instead of escaping the turn later.
    const admitted = await this.admitStepSelection(position, baseline, proposed, claimed, signal)
    signal.throwIfAborted()
    const selection = admitted.selection
    const toolSet = await this.loopCtx.tools.resolve({ agent: this, modelSelection: selection, signal })
    try {
      const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolSet })
      signal.throwIfAborted()
      const decision = await this.dispatch.waterfall(
        'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
        (): Promise<PreStepDecision> => {
          const sections = renderContextSections(assembly)
          const context = this.runtimeContext.project(sections)
          return Promise.resolve<PreStepDecision>({
            kind: 'enter',
            messages: context === undefined ? claimed : [...claimed, context],
          })
        },
      )
      signal.throwIfAborted()
      if (decision.kind === 'reject') {
        toolSet.dispose()
        return decision
      }
      return {
        ...decision,
        assembly,
        selection,
        toolSet,
        ...admitted.request === undefined ? {} : { request: admitted.request },
      }
    } catch (error: unknown) {
      toolSet.dispose()
      throw error
    }
  }

  /**
   * Bind the adapter for a step selection that changes the baseline route,
   * before tools, prompt assembly, `agent/pre-step`, or `step/start`.
   *
   * The final request config is resolved through `agent/request` under the
   * admission lease's signal, so the preparation that proves this target
   * carries exactly what the step would dispatch and shares any routing
   * deadline. After preparation settles, the lease re-reads the owner's
   * Session identity and selection revision: a manual reselect discards the
   * prepared call and re-derives the final config for that selection.
   *
   * A failed or timed-out preparation dispatches `agent/step-model-fallback`;
   * without a distinct fallback selection the original failure stays terminal.
   * The fallback re-derives its own request config from its own seed under the
   * turn signal, so no control from the failed target reaches the route the
   * step dispatches and an expired routing budget cannot block the safe
   * continuation. It is prepared once, and a failure after any dispatch is
   * never replayed here.
   * @param position - the step this preparation admits.
   * @param baseline - selection captured before `agent/resolve-step-model`.
   * @param selection - selection resolved for the step.
   * @param messages - messages claimed for the step.
   * @param signal - the turn's cancellation signal.
   * @returns the selection the step must use and any request already bound for it.
   */
  private async admitStepSelection(
    position: { turn: number; step: number },
    baseline: Readonly<ModelSelection>,
    selection: Readonly<ModelSelection>,
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ): Promise<{ selection: Readonly<ModelSelection>; request?: PreparedRequest }> {
    if (selection.provider === baseline.provider && selection.model === baseline.model) {
      return { selection }
    }
    const lease = await this.admissionLease(position, baseline, selection, messages, signal)
    try {
      let chosen = selection
      while (true) {
        signal.throwIfAborted()
        let config: LlmCallConfig
        try {
          config = await this.proposeRequestConfig(position.turn, position.step, chosen, signal, lease.signal)
        } catch (error: unknown) {
          // External cancellation keeps its original reason.
          signal.throwIfAborted()
          // A config that violates the fixed route is a listener contract
          // error, not a budget expiry, so it stays outside the fallback.
          if (!lease.signal.aborted) throw error
          return await this.fallbackAdmission(
            position, baseline, chosen, messages, signal, 'prepare_timeout', error,
          )
        }
        let request: PreparedRequest
        try {
          request = await this.bindRequest(config, signal, lease.signal)
        } catch (error: unknown) {
          signal.throwIfAborted()
          const reason = lease.signal.aborted ? 'prepare_timeout' : 'prepare_failed'
          return await this.fallbackAdmission(position, baseline, chosen, messages, signal, reason, error)
        }
        const update: StepAdmissionUpdate = lease.revalidate?.(chosen) ?? { kind: 'current' }
        if (update.kind === 'current') {
          signal.throwIfAborted()
          return { selection: chosen, request }
        }
        if (update.kind === 'stale') {
          signal.throwIfAborted()
          throw new Error(`agent "${this.id}": step ${position.turn}/${position.step} admission is stale`)
        }
        // The owner selected another value while this call prepared. The old
        // prepared call was never dispatched; discard it and bind the new one
        // under the same budget.
        chosen = update.selection
      }
    } finally {
      lease.release()
    }
  }

  /**
   * Claim the cancellation budget that bounds this changed route's admission.
   * @param position - the step this preparation admits.
   * @param baseline - selection captured before `agent/resolve-step-model`.
   * @param selection - selection resolved for the step.
   * @param messages - messages claimed for the step.
   * @param signal - the turn's cancellation signal.
   * @returns the lease the loop uses and releases.
   */
  private async admissionLease(
    position: { turn: number; step: number },
    baseline: Readonly<ModelSelection>,
    selection: Readonly<ModelSelection>,
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ): Promise<StepAdmissionLease> {
    const lease = await this.dispatch.waterfall(
      'agent/step-model-admission', {
        messages: [...messages],
        turn: position.turn,
        step: position.step,
        signal,
        modelSelection: selection,
        baseline,
      },
      (): Promise<StepAdmissionLease> => Promise.resolve({ signal, release: () => {} }),
    )
    signal.throwIfAborted()
    return lease
  }

  /**
   * Dispatch the safe fallback for a preparation that failed or spent its
   * admission budget, then derive and bind the fallback route's own request.
   * @param position - the step this preparation admits.
   * @param baseline - the step's baseline selection.
   * @param selection - the selection whose preparation failed.
   * @param messages - messages claimed for the step.
   * @param signal - the turn's cancellation signal; the HTTP or routing budget is already spent.
   * @param reason - whether preparation failed or the shared budget expired.
   * @param cause - the original failure to keep when no distinct fallback exists.
   * @returns the fallback selection and its request.
   */
  private async fallbackAdmission(
    position: { turn: number; step: number },
    baseline: Readonly<ModelSelection>,
    selection: Readonly<ModelSelection>,
    messages: readonly UserMessage[],
    signal: AbortSignal,
    reason: 'prepare_failed' | 'prepare_timeout',
    cause: unknown,
  ): Promise<{ selection: Readonly<ModelSelection>; request?: PreparedRequest }> {
    const fallback = await this.dispatch.waterfall(
      'agent/step-model-fallback', {
        messages: [...messages],
        turn: position.turn,
        step: position.step,
        signal,
        modelSelection: selection,
        baseline,
        reason,
      },
      () => Promise.resolve<Readonly<ModelSelection> | undefined>(undefined),
    )
    signal.throwIfAborted()
    // A timeout with no owning fallback still continues on the route the step
    // would have used without routing; a plain failure stays terminal unless a
    // listener supplies a distinct selection.
    const next = fallback ?? (reason === 'prepare_timeout' ? baseline : undefined)
    if (next === undefined || sameRoute(next, selection)) throw cause
    try {
      // The fallback's seed config carries only its own route and the controls
      // previously logged for the step's baseline route.
      const config = await this.proposeRequestConfig(position.turn, position.step, next, signal)
      signal.throwIfAborted()
      return { selection: next, request: await this.bindRequest(config, signal) }
    } catch (fallbackError: unknown) {
      signal.throwIfAborted()
      throw fallbackError
    }
  }

  /**
   * Resolve the call config `agent/request` proposes for one selection and
   * enforce the route a step already fixed.
   * @param turn - the open turn number.
   * @param step - the step whose request this is.
   * @param selection - the selection the step must use.
   * @param signal - the turn's cancellation signal.
   * @param budget - an admission budget that may abort the waterfall first.
   * @returns the final config the request will dispatch.
   */
  private async proposeRequestConfig(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
    budget?: AbortSignal,
  ): Promise<LlmCallConfig> {
    signal.throwIfAborted()
    budget?.throwIfAborted()
    const seedConfig = this.seedRequestConfig(selection)
    const work = this.dispatch.waterfall(
      'agent/request', { turn, step, signal: budget ?? signal },
      () => Promise.resolve(seedConfig),
    )
    const proposedConfig = budget === undefined ? await work : await settleWithinBudget(work, budget)
    ;(budget ?? signal).throwIfAborted()
    if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) {
      throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposedConfig.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    return proposedConfig
  }

  /**
   * Prepare the final config a request would dispatch, tolerating a route that
   * middleware may still serve without a registered adapter.
   * @param config - the config resolved for this request.
   * @param signal - the turn's cancellation signal.
   * @param budget - an admission budget that may abort preparation first.
   * @returns the bound call, or the config alone when no adapter is registered.
   */
  private async bindRequest(
    config: LlmCallConfig,
    signal: AbortSignal,
    budget?: AbortSignal,
  ): Promise<PreparedRequest> {
    signal.throwIfAborted()
    budget?.throwIfAborted()
    const work = this.loopCtx.llm.prepareCall(config, budget ?? signal)
    try {
      const preparedCall = budget === undefined ? await work : await settleWithinBudget(work, budget)
      return { config: preparedCall.config, preparedCall }
    } catch (error: unknown) {
      if (error instanceof LlmError && error.code === 'NO_ADAPTER') return { config }
      throw error
    }
  }

  /** Whether the assembled tool schemas differ from the logged request header's. */
  private toolsChanged(tools: PromptAssembly['tools']): boolean {
    const baseline = this.session.requestHeader()
    if (baseline === undefined) return false
    return !headerEquals(baseline, canonicalHeader({ ...baseline, tools: [...tools] }))
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' }
          return false
        }
        try {
          if (turnEnds && decision.messages.length === 0) break
          // A removed waking message or an enter decision rewritten to empty
          // still owns the initial turn boundary, but it spends no model call.
          if (phase.step === 0 && decision.messages.length === 0) {
            turnEnds = { kind: 'completed' }
            return false
          }
          signal.throwIfAborted()
          this.session.append('step/start', { turn, step })
          phase.step = step
          const toolRecovery = new ToolCallRecovery()
          const stopRecovery = this.ctx.on('session/event', (session, event) => {
            if (session === this.session) toolRecovery.observe(event)
          })
          try {
            // max-tokens is sticky: once any step hits the ceiling, later steps
            // that complete normally must not downgrade the turn outcome.
            const stepEnd = await this.step(decision)
            // max-tokens stays sticky: a later completed step must not
            // downgrade the turn outcome.
            if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
          } catch (error: unknown) {
            try {
              for (const event of toolRecovery.results()) {
                this.session.append('tool/result', event.data, {
                  surfaceOp: 'append',
                  ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
                })
              }
            } catch (recoveryError: unknown) {
              throw new AggregateError([error, recoveryError], 'Step failed and its pending tool results could not be recorded', { cause: error })
            }
            throw error
          } finally {
            stopRecovery()
            this.session.append('step/end', { turn, step })
          }
        } finally {
          // Admission closes once the step's tool batch settles or no step opens.
          decision.toolSet.dispose()
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      // Every failure is structured: an `LlmError` keeps its facts, a tool
      // activation failure keeps its code, and anything else flattens to
      // `errorChain` text under the `UNKNOWN` code.
      turnEnds = {
        kind: 'error',
        error: error instanceof LlmError
          ? error.failure
          : { message: errorChain(error), code: error instanceof ToolActivationError ? error.code : 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly } = decision
    const renderedPrompt = renderPrompt(assembly)
    // A switched selection already resolved and bound its final request during
    // admission; only later attempts (and the baseline route) prepare here.
    let admittedRequest = decision.request
    let firstAttempt = true
    // Counted per step: regenerations answer a model output the loop could not
    // execute, so they spend the step's own request budget like any attempt.
    let toolCallRecoveries = 0
    while (true) {
      const { config, preparedCall } = firstAttempt && admittedRequest !== undefined
        ? admittedRequest
        : await this.prepareRequest(turn, step, decision.selection, signal)
      admittedRequest = undefined
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal), modelSelection: decision.selection,
      })
      const sections = renderContextSections(currentContext)
      const context = this.runtimeContext.project(sections)
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      const commits = this.systemPrompt.project(renderedPrompt, {
        inHistory: preparedCall?.systemPromptUpdate === 'in-history',
        startsSeries: startsRequestSeries
          || this.requestSurfaceGeneration !== this.session.surface.contentGeneration
          || (preparedCall?.toolUpdate === undefined && this.toolsChanged(assembly.tools)),
      })
      for (const { message, intent } of commits) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      let contextAdmitted = false
      if (firstAttempt) {
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' })
              contextAdmitted = true
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' })
          }
        }
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' })
      }
      firstAttempt = false
      const request = this.buildRequest(config, preparedCall, assembly.tools, { turn, step }, startsRequestSeries, signal)
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      let started = false
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          live.push(chunk)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: request.provider,
                    model: request.model,
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        throw error
      }
      try {
        const finish = live.finish
        // A response whose tool calls cannot run leaves nothing to dispatch. When
        // the failure is the model's own argument JSON (never a broken envelope),
        // feed the correction back and let it re-issue the call in this step.
        if (finish.kind === 'error' && finish.failure.code === INVALID_TOOL_ARGUMENTS_CODE
          && toolCallRecoveries < this.loopCtx.agentLoop.config.maxToolCallRecoveries) {
          toolCallRecoveries += 1
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          this.recordToolCallRecovery('invalid-tool-arguments', finish.failure.message)
          signal.throwIfAborted()
          continue
        }
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          const action = await this.dispatch.waterfall(
            'agent/request-error', {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          signal.throwIfAborted()
          if (action?.kind !== 'retry') {
            throw LlmError.fromFailure(finish.failure)
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        live.settle(
          'assistant/message',
          () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...live.usage === undefined ? {} : { usage: live.usage },
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq,
        )
        if (finish.kind === 'max-tokens') {
          // Tool calls the output limit cut off never run. Keep the safe prefix,
          // then ask for a smaller re-issue instead of ending the turn here.
          if (live.droppedToolCalls && toolCallRecoveries < this.loopCtx.agentLoop.config.maxToolCallRecoveries) {
            toolCallRecoveries += 1
            this.recordToolCallRecovery('truncated-tool-calls', '')
            signal.throwIfAborted()
            continue
          }
          return { kind: 'max-tokens' }
        }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
        try {
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls, signal, agent: this, log: { turn, step },
            maxParallelToolCalls, toolSet: decision.toolSet,
          })
          for (const context of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          return result.concluded ? { kind: 'completed' } : null
        } catch (error: unknown) {
          if (!(error instanceof ToolBatchExecutionError)) throw error
          for (const context of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          throw error.cause
        }
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  /**
   * Append the model-facing correction for a response the loop could not turn
   * into executable tool calls. The failed attempt is already settled as
   * `assistant/attempt`; this message is the only new model-visible input, so
   * the next request stays reconstructable from the log.
   * @param reason - which model-output defect dropped the calls.
   * @param detail - provider or adapter detail quoted for diagnosis.
   */
  private recordToolCallRecovery(
    reason: 'invalid-tool-arguments' | 'truncated-tool-calls',
    detail: string,
  ): void {
    const summary = reason === 'invalid-tool-arguments'
      ? 'the previous tool call did not run: its arguments were not valid JSON'
      : 'the previous tool call did not run: the output limit cut it off'
    this.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: toolCallRecoveryNotice(reason, detail) }],
      source: { kind: MODEL_REQUEST_RECOVERY_SOURCE, form: 'notice', summary: boundContextSummary(summary) },
    }), { surfaceOp: 'append' })
  }

  /**
   * Resolve an attempt's final request config through `agent/request` and bind
   * its adapter. This runs after admission for the baseline route and for
   * retries; a failure here is terminal because a request may already have
   * been dispatched.
   * @param turn - the open turn number.
   * @param step - the step whose request this is.
   * @param selection - the selection the step must use.
   * @param signal - the turn's cancellation signal.
   * @returns the config to dispatch and its bound call, when an adapter exists.
   */
  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<PreparedRequest> {
    const proposedConfig = await this.proposeRequestConfig(turn, step, selection, signal)
    const request = await this.bindRequest(proposedConfig, signal)
    signal.throwIfAborted()
    return request
  }

  /**
   * Build the pre-replacement request config for one step selection: the
   * previous header's controls or the instance's output cap, with the
   * selection's complete route.
   * @param selection - the step's resolved selection.
   * @returns a detached, frozen config for `agent/request` and `prepareCall()`.
   */
  private seedRequestConfig(selection: Readonly<ModelSelection>): LlmCallConfig {
    const maxTokens = this.options.maxTokens
    // A loop instance seeds output controls from its options until it logs its
    // own header; later steps re-resolve marked defaults.
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
      ? requestProposal(this.session.requestHeader()!)
      : maxTokens === undefined ? {} : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    return deepFreeze(structuredClone({ ...controls, ...selection }))
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools.filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? []).filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [...additions, ...removals] }),
          ...additions.length > 0 ? { headerSeq } : {},
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    const boundaryMessages = session.deriveMessages()
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      messages: boundaryMessages,
      toolHistory: session.toolHistory(),
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
