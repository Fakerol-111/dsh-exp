/**
 * Decision routing service: native call orchestration, candidate and effort
 * validation, mode policy, and the one-shot task-start binding retained for the
 * Agent Loop integration.
 *
 * @module @deepseek-ai/dsh-decision-routing/service
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Service, type Context } from '@deepseek-ai/cordis'
import { selectTaskContext } from './task-context.ts'
import { parseTaskPackage, requestTaskPackage } from './task-package.ts'
import type { TaskPackagePrefix } from './task-package.ts'
import { chunkContext } from './context-chunker.ts'
import { scoreContext, type ContextDecision } from './context-selector.ts'
import { buildChildContext } from './context-builder.ts'
import { ContextExperimentRun, readContextDispatch, type CapturedExecutor, type ContextDispatchSnapshot } from './context-experiment.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, ModelSelection, StepAdmissionLease, StepAdmissionUpdate } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError, type ContentBlock, type ReasoningEffortId, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type { DecisionDiagnostic, DecisionTelemetryRecord } from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tools'
import {
  AlibabaDecisionClient,
  boundedState,
  readChoiceAnswer,
  readNoulAnswer,
  type NativeAuditMapping,
  type NativeChoiceQuestion,
  type NativeDecisionResult,
  type NativeDecisionExchange,
  type NativeNoulQuestion,
  type NativeQuestion,
} from './alibaba.ts'
import { resolveCatalog, settleWithCancellation, type ResolvedCandidate, type RoutingCatalog } from './catalog.ts'
import {
  agentLoopEnabled,
  executionEnabled,
  taskStartEnabled,
  type ResolvedDecisionConfig,
  type ResolvedDecisionRoute,
  type ResolvedDelegationConfig,
  type ResolvedExecutionConfig,
} from './config.ts'
import {
  DelegationController,
  parseScopePaths,
  parseWorkIntent,
  type DelegationOption,
} from './delegation.ts'
import {
  CHEAP_LABEL,
  STRONG_LABEL,
  claimedConversation,
  continuationPackage,
  currentExecutorLabel,
  currentTask,
  executionPackage,
  executionQuestions,
  executionState,
  executionStateDigest,
  generationPackage,
  mapExecutionChoice,
  pendingBatch,
  pendingToolMeta,
  settledToolMeta,
  type PendingBatch,
  type PendingBatchRequest,
} from './execution.ts'
import { SessionSignalTracker, type SessionSignals } from './signals.ts'
import type {
  DecisionAgentLoopInput,
  DecisionAgentLoopOutcome,
  DecisionDelegationOutcome,
  DecisionExecutionOutcome,
  DecisionIntentClarity,
  DecisionLoopAgent,
  DecisionStepAdmissionInput,
  DecisionStepFallbackInput,
  DecisionSuggestion,
  DecisionSegmentOutcome,
  DecisionSegmentRequest,
  DecisionTaskStartInput,
  DecisionTaskStartOutcome,
  ExecutionLabel,
} from './types.ts'

const EFFORT_QUESTION = 'effort'
const ROUTE_QUESTION = 'route'
const ROUTE_FIT_QUESTION = 'route_fit'
const HANDOFF_QUESTION = 'handoff'
const INTENT_QUESTION = 'intent'
const CONTINUE_PARENT = 'continue'
const KEEP_CURRENT = 'keep_current'
const CURRENT_ROUTE = 'current'
const INTENT_CLEAR = 'clear'
const INTENT_UNCLEAR = 'unclear'

/** What one completed native response means before mode policy is applied. */
interface MappedAnswers {
  readonly suggestions: readonly DecisionSuggestion[]
  /** Clarity of the invoked next-work intent, when the intent question was submitted. */
  readonly intent?: DecisionIntentClarity
}

/** Owner state read after a Decision wait decided whether the answer still applies. */
type LoopWaitOutcome =
  | { readonly kind: 'valid' }
  /** The Agent or its Session is gone; the answer cannot be recorded against it. */
  | { readonly kind: 'stale' }
  /** The owner selected another model or effort while the native call was pending. */
  | { readonly kind: 'reselect'; readonly selection: Readonly<ModelSelection> }

/** One loop Decision held until its step is admitted or its turn closes. */
interface PendingLoopTelemetry {
  readonly session: Session
  readonly turn: number
  readonly step: number
  readonly baseline: Readonly<ModelSelection>
  /** Agent selection before this step's policy baseline was resolved. */
  readonly selectionBefore: Readonly<ModelSelection>
  /** Selection this Decision adopted for the step. */
  readonly selection: Readonly<ModelSelection>
  /** Manual-selection revision observed before this Decision waited. */
  readonly revision: number
  /** Monotonic start of this Decision; a changed route's admission resumes blocking from it. */
  readonly startedMono: number
  /**
   * The step adopted a changed route, so the real request preparation runs
   * after this Decision returns and `blockingMs` settles at admission instead
   * of when the hook returned.
   */
  readonly awaitsAdmission: boolean
  /** Admission already settled `blockingMs`; a late preparation result must not extend it. */
  readonly admissionSettled?: boolean
  readonly telemetry: DecisionTelemetryRecord
  /**
   * The step adopts an automatic route switch. Its quota and cooldown count
   * only once the step opens, so a rejected, emptied, or cancelled step never
   * spends the task run's switch budget.
   */
  readonly appliedSwitch: boolean
  /**
   * Outcome to record if the adopted switch cannot prepare its actual request:
   * the independent effort on the baseline route, or the bare baseline. Absent
   * for effort-only decisions and every non-switch outcome.
   */
  readonly fallback?: {
    readonly selection: Readonly<ModelSelection>
    readonly telemetry: DecisionTelemetryRecord
  }
}

/** One task run's automatic execution-routing state. */
interface ExecutionRun {
  /** Turn this run belongs to; a new turn starts a new run. */
  readonly turn: number
  /** Execution-label decisions already spent in this run. */
  decisions: number
  /** Step of the newest judgment, used by the configured cooldown rule. */
  last: { readonly turn: number; readonly step: number } | undefined
}

/** One execution-label judgment per parent model response, shared by its calls. */
interface ExecutionBoundary {
  /** Turn that owns the batch. */
  readonly turn: number
  /** Step that owns the batch. */
  readonly step: number
  /** Calls of this batch that already entered the boundary. */
  readonly asked: Set<string>
  /** The batch's shared judgment; present once its first call opened it. */
  pending?: Promise<DecisionExecutionOutcome>
}

/**
 * One routing boundary's facts. The tool-batch trigger supplies `batch` and
 * `callId`; the pre-generation trigger supplies the step's claimed `messages`
 * and no batch, because the parent has not generated the work yet.
 */
interface BoundaryInput {
  /** Parent Agent whose work is being routed. */
  readonly agent: Agent
  /** Turn that owns the boundary. */
  readonly turn: number
  /** Step that owns the boundary. */
  readonly step: number
  /** External cancellation. */
  readonly signal: AbortSignal
  /** Calls of the already generated parent response, for the tool-batch trigger. */
  readonly batch?: PendingBatchRequest
  /** Call identity the dispatch boundary is preparing, for the tool-batch trigger. */
  readonly callId?: string
  /** Messages claimed for the step, for the pre-generation trigger. */
  readonly messages?: readonly UserMessage[]
  /** Current assembled parent input, without committing the proposed step. */
  readonly requestPrefix?: TaskPackagePrefix
}

/** Validated resources one batch judgment needs. */
interface BoundaryContext {
  readonly execution: ResolvedExecutionConfig
  readonly route: ResolvedDecisionRoute
  readonly client: AlibabaDecisionClient
  readonly maxStateBytes: number
  readonly summaryBytes: number
  readonly delegation: ResolvedDelegationConfig | undefined
}

/**
 * The routing deadline retained past `resolveAgentLoopStep()` so the adopted
 * route's final config and admission `prepareCall()` share the same budget.
 * The Agent Loop claims it through `agent/step-model-admission` and releases it
 * when admission settles; the service also disposes it on the turn's end or
 * when the Agent is disposed.
 */
interface PendingAdmissionBudget {
  readonly session: Session
  readonly turn: number
  readonly step: number
  readonly baseline: Readonly<ModelSelection>
  readonly selection: Readonly<ModelSelection>
  readonly revision: number
  readonly deadline: DecisionDeadline
  readonly signal: AbortSignal
}

/** Either the target selection a switch may use, or the reason it may not. */
type RouteSwitchEligibility =
  | { readonly selection: Readonly<ModelSelection>; readonly reason?: undefined }
  | { readonly reason: string; readonly selection?: undefined }

/**
 * Chooses a reasoning effort or an allowed execution model before the first
 * task request, records the Decision diagnostics, and retains the one-shot
 * outcome for the later Agent Loop integration.
 */
export class DecisionRoutingService extends Service {
  private readonly config: ResolvedDecisionConfig
  private readonly client: AlibabaDecisionClient | undefined
  private readonly taskStart = new WeakMap<object, DecisionTaskStartOutcome>()
  private readonly disposed = new WeakSet<object>()
  /** One Agent Loop Decision waiting for the step admission that decides its durable outcome. */
  private readonly pendingLoops = new Map<string, PendingLoopTelemetry>()
  /** One adopted switch's admission budget, retained until the loop claims or cleanup drops it. */
  private readonly admissionBudgets = new Map<string, PendingAdmissionBudget>()
  /** Monotonic manual-selection revisions observed per Session. */
  private readonly selectionRevisions = new WeakMap<Session, number>()
  /** Applied automatic switches per task run, used by the quota and cooldown limits. */
  private readonly switchRuns = new WeakMap<Session, { turn: number; count: number; lastStep: number }>()
  /** Original selection a Session started from; one-step authorization restores it. */
  private readonly homeSelections = new WeakMap<Session, Readonly<ModelSelection>>()
  /** Step whose adopted switch is the most recent one, used by automatic escalation. */
  private readonly lastSwitches = new WeakMap<Session, { turn: number; step: number }>()
  /** Automatic escalations per task run, reported in the next Decision state. */
  private readonly escalationRuns = new WeakMap<Session, { turn: number; count: number }>()
  /** Automatic execution-label routing state per task run. */
  private readonly executionRuns = new WeakMap<Session, ExecutionRun>()
  /** Batch boundary of the most recent parent model response, one judgment per batch. */
  private readonly executionBoundaries = new WeakMap<Session, ExecutionBoundary>()
  /** Bounded structured evidence read from Session events. */
  private readonly signals: SessionSignalTracker
  private readonly contextReplay: ContextDispatchSnapshot | undefined
  private readonly replayedSessions = new WeakSet<Session>()
  /** Private work-segment execution; absent when delegation is off. */
  private readonly delegation: DelegationController | undefined

  /**
   * @param ctx - context carrying the LLM capability service.
   * @param config - validated routing policy.
   */
  constructor(ctx: Context, config: ResolvedDecisionConfig) {
    super(ctx, 'decisionRouting')
    this.config = config
    this.client = config.decision === undefined ? undefined : new AlibabaDecisionClient(config.decision)
    this.delegation = config.delegation === undefined
      ? undefined
      : new DelegationController(ctx, config.delegation)
    const contextSelection = config.execution?.contextSelection
    const pipeline = config.execution?.contextPipeline
    const replayFrom = pipeline?.experiment?.replayFrom
    this.contextReplay = replayFrom === undefined ? undefined : readContextDispatch(replayFrom)
    this.signals = new SessionSignalTracker(contextSelection === undefined || config.delegation === undefined
      ? undefined
      : { maxCandidates: contextSelection.maxCandidates, perToolChars: config.delegation.handoff.perToolChars },
    pipeline?.maxTrajectoryBytes)
    ctx.on('session/event', (session, event) => {
      this.signals.observe(session, event)
      if (event.type === 'model/selection') {
        this.selectionRevisions.set(session, (this.selectionRevisions.get(session) ?? 0) + 1)
      } else if (event.type === 'step/start') {
        this.commitLoopTelemetry(session, event.data.turn, event.data.step)
      } else if (event.type === 'turn/end') {
        this.rejectLoopTelemetry(session, event.data.turn, event.data.reason)
      }
    })
    /* v8 ignore start -- Agent tree disposal is exercised by the Loader composition test. */
    ctx.on('agent/disposed', ({ agent }) => {
      this.signals.forget(agent.session)
      this.forgetAgent(agent)
    })
    /* v8 ignore stop */
  }

  /**
   * Resolve the first task request's complete selection.
   * @param input - accepted task facts, baseline selection, and cancellation.
   * @returns the effective selection plus durable Decision diagnostics.
   * @throws the caller's abort reason when the task-start flow is cancelled.
   */
  async resolveTaskStart(input: DecisionTaskStartInput): Promise<DecisionTaskStartOutcome> {
    const startedMono = performance.now()
    const startedAt = Date.now()
    const disabled = disabledOutcome(input.baseline)
    if (!taskStartEnabled(this.config) || this.client === undefined) return disabled
    const route = this.config.decision
    const maxStateBytes = this.config.maxStateBytes
    /* v8 ignore next -- taskStartEnabled already requires both fields. */
    if (route === undefined || maxStateBytes === undefined) return disabled
    const wantsEffort = this.config.effortSelection !== 'off'
    const wantsRoute = this.config.modelSwitch !== 'off'
    if (!wantsEffort && !wantsRoute) return disabled

    const decisionId = `decision:${randomUUID()}`
    input.signal.throwIfAborted()
    const deadline = startDeadline(route.timeoutMs)
    const signal = AbortSignal.any([input.signal, deadline.signal])
    try {
      let catalog
      try {
        catalog = await resolveCatalog(
          this.ctx.llm,
          input.baseline,
          wantsRoute ? this.config.candidates : [],
          wantsEffort,
          signal,
        )
      } catch {
        throwIfExternalAbort(input.signal)
        return this.failure(
          input, decisionId, startedMono, startedAt,
          [EFFORT_QUESTION, ROUTE_QUESTION], deadline.signal.aborted ? 'timeout' : 'api_error',
        )
      }

      const questions = buildQuestions(catalog.baselineEfforts, catalog.candidates, this.config, [], false, 'task_start')
      if (Object.keys(questions).length === 0) return disabled

      const state = boundedState({
        stage: 'task_start',
        baseline: {
          provider: input.baseline.provider,
          model: input.baseline.model,
          ...input.baseline.reasoningEffort === undefined
            ? {}
            : { effort: String(input.baseline.reasoningEffort) },
        },
      }, input.task, maxStateBytes)
      if (state === undefined) {
        return this.failure(input, decisionId, startedMono, startedAt, Object.keys(questions), 'state_too_large')
      }

      let result: NativeDecisionResult
      try {
        result = await this.client.decide(
          { model: route.model, state, questions },
          signal,
          input.signal,
          deadline.signal,
        )
      } catch (error: unknown) {
        throwIfExternalAbort(input.signal)
        throw error
      }

      const blockingMs = elapsed(startedMono)
      if (result.kind === 'failure') {
        return this.failure(input, decisionId, startedMono, startedAt, Object.keys(questions), result.reason, blockingMs)
      }
      // A response that arrives after host cancellation must not create an Agent later.
      input.signal.throwIfAborted()
      const mapped = mapAnswers(result, input.baseline, catalog.candidates, this.config, questions, [])
      return finish(this.config, input, decisionId, startedAt, blockingMs, result, mapped.suggestions)
    } finally {
      deadline.dispose()
    }
  }

  /**
   * Resolve one Agent Loop step's complete selection before the loop fixes its
   * tools, prompt, prepared call, and request header.
   *
   * The loop runs after a tool batch settles and before the parent's next model
   * request, so the intent judgment reads the declaration made before that
   * executed batch; it never intercepts or changes the batch.
   * @param input - claimed step facts, baseline selection, and cancellation.
   * @returns the selection the step must use plus durable Decision diagnostics.
   * @throws the caller's abort reason when the step is cancelled during the wait.
   */
  async resolveAgentLoopStep(input: DecisionAgentLoopInput): Promise<DecisionAgentLoopOutcome> {
    const session = input.agent.session
    const actual = input.selection
    // One-step authorization: a candidate selected for the previous step is
    // not the baseline of this one. The first non-candidate selection is the
    // Session's home route, and a candidate baseline is replaced by it before
    // any check, state, question, or fallback is built.
    const baseline = this.policyBaseline(session, actual)
    // A delegated child runs with its own task and model. The routing policy is
    // parent-only, so a child never delegates again or reroutes itself.
    if (session.header.origin === 'subagent') return disabledLoopOutcome(baseline)
    const bound = this.claimTaskStart(input.agent)
    // A manual choice locks the step's route and effort. Claim the binding so a
    // later step cannot reuse it, but never override the user's selection.
    if (input.agent.model.selectionSource() === 'manual') return disabledLoopOutcome(baseline)
    if (bound !== undefined && bound.status !== 'disabled') {
      // One request is one decision: a host that resolved task-start selection
      // for this Agent reuses it on the first loop step instead of asking again.
      const reuse = sameSelection(bound.selection, baseline) ? bound.selection : baseline
      return { selection: reuse, status: bound.status, suggestions: [], blockingMs: 0 }
    }
    if (!agentLoopEnabled(this.config) || this.client === undefined) return disabledLoopOutcome(baseline)

    const revision = this.selectionRevision(session)
    const signals = this.signals.of(session)
    // A one-step candidate step that failed is taken back by the host before
    // the next Decision; the parent never has to detect the failure itself.
    const escalated = this.autoEscalation(input, session, baseline)
    if (escalated !== undefined) return escalated
    // The loop decides after a tool batch settles. A step with no completed
    // tool evidence yet keeps the baseline without a native call.
    if (this.config.requireToolBatch && signals.batches.length === 0) {
      return disabledLoopOutcome(baseline)
    }
    const route = this.config.decision
    const maxStateBytes = this.config.maxStateBytes
    const maxToolSummaryBytes = this.config.maxToolSummaryBytes
    /* v8 ignore next -- agentLoopEnabled requires all three fields. */
    if (route === undefined || maxStateBytes === undefined || maxToolSummaryBytes === undefined) {
      return disabledLoopOutcome(baseline)
    }

    input.signal.throwIfAborted()
    const startedMono = performance.now()
    const startedAt = Date.now()
    const decisionId = `decision:${randomUUID()}`
    const deadline = startDeadline(route.timeoutMs)
    const signal = AbortSignal.any([input.signal, deadline.signal])
    let admissionBudget: PendingAdmissionBudget | undefined
    try {
      const wantsEffort = this.config.effortSelection !== 'off'
      const wantsRoute = this.config.modelSwitch !== 'off'
      const delegationOptions = this.delegation?.available(session, signals) ?? []
      const wantsHandoff = delegationOptions.length > 0
      let catalog
      try {
        catalog = await resolveCatalog(
          this.ctx.llm,
          baseline,
          wantsRoute ? this.config.candidates : [],
          wantsEffort,
          signal,
        )
      } catch {
        this.throwIfCancelled({ input, session, revision, baseline, decisionId, startedMono, startedAt })
        return this.failLoopAfterWait({
          input,
          session,
          baseline,
          revision,
          decisionId,
          startedMono,
          startedAt,
          checks: [EFFORT_QUESTION, ROUTE_QUESTION],
          reason: deadline.signal.aborted ? 'timeout' : 'api_error',
        })
      }

      this.throwIfCancelled({ input, session, revision, baseline, decisionId, startedMono, startedAt })
      const questions = buildQuestions(
        catalog.baselineEfforts,
        catalog.candidates,
        this.config,
        delegationOptions,
        this.config.evidence,
        'agent_loop',
      )
      if (Object.keys(questions).length === 0) {
        // With no judgment to submit, the step keeps the selection the
        // waterfall resolved; only a manual reselection replaces it. A policy
        // that enabled no judgment performed no capability wait to settle.
        if (!wantsEffort && !wantsHandoff && !(wantsRoute && this.config.candidates.length > 0)) {
          return disabledLoopOutcome(baseline)
        }
        return this.failLoopAfterWait({
          input,
          session,
          baseline,
          revision,
          decisionId,
          startedMono,
          startedAt,
          checks: [
            ...wantsEffort ? [EFFORT_QUESTION] : [],
            ...wantsRoute ? [ROUTE_QUESTION] : [],
            ...wantsHandoff ? [HANDOFF_QUESTION] : [],
          ],
          reason: 'no_questions',
        })
      }

      const state = loopState(
        session,
        input.messages,
        baseline,
        maxStateBytes,
        maxToolSummaryBytes,
        {
          signals,
          evidence: this.config.evidence,
          candidates: catalog.candidates,
          delegationOptions,
          oneStep: this.config.modelSwitchLimits.oneStep,
          previousStep: this.config.modelSwitchLimits.oneStep && this.isCandidateSelection(actual)
            ? { provider: actual.provider, model: actual.model }
            : undefined,
        },
      )
      if (state === undefined) {
        return this.failLoopAfterWait({
          input,
          session,
          baseline,
          revision,
          decisionId,
          startedMono,
          startedAt,
          checks: Object.keys(questions),
          reason: 'state_too_large',
        })
      }

      let result: NativeDecisionResult
      try {
        result = await this.client.decide(
          { model: route.model, state, questions },
          signal,
          input.signal,
          deadline.signal,
          native => intentAudit(native, questions),
        )
      } catch (error: unknown) {
        this.throwIfCancelled({ input, session, revision, baseline, decisionId, startedMono, startedAt })
        throw error
      }
      // Cancellation wins over any answer that settled concurrently.
      this.throwIfCancelled({
        input,
        session,
        revision,
        baseline,
        decisionId,
        startedMono,
        startedAt,
        usage: result.kind === 'success' ? result.usage : undefined,
      })
      const blockingMs = elapsed(startedMono)
      if (result.kind === 'failure') {
        return this.failLoopAfterWait({
          input,
          session,
          baseline,
          revision,
          decisionId,
          startedMono,
          startedAt,
          checks: Object.keys(questions),
          reason: result.reason,
          blockingMs,
        })
      }
      const wait = this.loopWaitOutcome(input, session, baseline, revision)
      if (wait.kind === 'stale') return this.staleLoopOutcome(baseline, blockingMs)
      if (wait.kind === 'reselect') {
        // The owner changed the selection while the native call was pending;
        // the step uses that choice and never the stale suggestion. The
        // reported usage still belongs to this Decision and keeps its record.
        return this.failLoopStep({
          input,
          decisionId,
          startedMono,
          startedAt,
          checks: Object.keys(questions),
          reason: 'selection_changed',
          blockingMs,
          selection: wait.selection,
          status: 'disabled',
          usage: result.usage,
        })
      }

      const mapped = mapAnswers(result, baseline, catalog.candidates, this.config, questions, delegationOptions)
      const outcome = await this.finishLoopStep(
        input,
        session,
        baseline,
        revision,
        decisionId,
        startedMono,
        startedAt,
        result,
        mapped.suggestions,
        mapped.intent,
        catalog,
        signal,
        delegationOptions,
      )
      admissionBudget = this.retainAdmissionBudget(
        session, input.turn, input.step, input.selection, revision, outcome, deadline, signal,
      )
      return outcome
    } finally {
      if (admissionBudget === undefined) {
        deadline.dispose()
      } else {
        this.disposeAdmissionBudget(session)
        this.admissionBudgets.set(session.id, admissionBudget)
      }
    }
  }

  /**
   * Route one explicitly declared work segment.
   *
   * The parent calls this from a tool, so the declaration and the host's choice
   * happen inside one step: when the Decision selects a candidate, the host
   * suspends the tool call, runs the candidate in the shared repository,
   * verifies the declared acceptance, and returns the outcome as the tool
   * result. Otherwise the parent keeps the segment and is told to do it itself.
   * This is the only path that can route a segment the parent has not started.
   * @param input - calling agent, declared segment, and call cancellation.
   * @returns the effective outcome and its model-facing text.
   */
  async requestSegment(input: {
    readonly agent: Agent
    readonly request: DecisionSegmentRequest
    readonly signal: AbortSignal
  }): Promise<DecisionSegmentOutcome> {
    const blocked = (reason: string, message: string): DecisionSegmentOutcome =>
      ({ status: 'blocked', reason, message })
    const session = input.agent.session
    const delegation = this.delegation
    if (delegation === undefined || this.config.delegation?.mode !== 'apply') {
      return blocked('delegation_disabled', 'The host is not routing explicit segments; do this work yourself now.')
    }
    if (session.header.origin === 'subagent') {
      return blocked('subagent_session', 'A delegated worker may not delegate again; do this work yourself now.')
    }
    const intentLine = segmentIntentLine(input.request)
    if (parseWorkIntent(intentLine) === undefined) {
      return blocked(
        'acceptance_invalid',
        'The acceptance must be one command line the host runs from the repository root, without ";" or an empty value. Fix the arguments and call again, or do this work yourself now.',
      )
    }
    const scopePrefixes = parseScopePaths(input.request.scope)
    if (scopePrefixes.length === 0) {
      return blocked(
        'scope_invalid',
        'The scope must name at least one repository-relative file or directory path, comma separated; the host needs it to tell a scoped change from an out-of-scope one. Fix the arguments and call again, or do this work yourself now.',
      )
    }
    const options = delegation.availableFor(session)
    if (options.length === 0) {
      return blocked('delegation_budget_exhausted', 'This task already used its delegation budget; do this work yourself now.')
    }
    const route = this.config.decision
    const maxStateBytes = this.config.maxStateBytes
    const client = this.client
    if (route === undefined || maxStateBytes === undefined || client === undefined) {
      return blocked('routing_disabled', 'The host is not routing explicit segments; do this work yourself now.')
    }
    const signals = this.signals.of(session)
    const baseline: Readonly<ModelSelection> = input.agent.model.current()
      ?? { provider: route.provider, model: route.model }
    const summaryBytes = this.config.maxToolSummaryBytes
    const recentToolResults = summaryBytes === undefined
      ? undefined
      : boundedRecentResults(recentToolFacts(signals), summaryBytes)
    const state = boundedState({
      stage: 'agent_loop',
      baseline: {
        provider: baseline.provider,
        model: baseline.model,
        ...baseline.reasoningEffort === undefined ? {} : { effort: String(baseline.reasoningEffort) },
      },
      ...recentToolResults === undefined ? {} : { recentToolResults },
      progress: { lastAssistantClaim: intentLine },
      package: {
        goal: input.request.goal.trim(),
        allowedPaths: scopePrefixes,
        facts: input.request.facts.trim(),
        direction: input.request.direction.trim(),
        acceptance: input.request.acceptance.trim(),
        stopIf: input.request.stopIf.trim(),
      },
      handoff: {
        repositoryPath: session.header.cwd ?? 'unknown',
        alreadyChangedFiles: signals.changedFiles,
      },
    }, currentTask(session, []), maxStateBytes)
    if (state === undefined) {
      return blocked('state_too_large', 'The host could not bound the routing state; do this work yourself now.')
    }
    const questions: Record<string, NativeQuestion> = { [HANDOFF_QUESTION]: handoffQuestion(options, 'request') }
    const decisionId = `decision:${randomUUID()}`
    const deadline = startDeadline(route.timeoutMs)
    let result: NativeDecisionResult
    try {
      result = await client.decide(
        { model: route.model, state, questions },
        input.signal,
        input.signal,
        deadline.signal,
        native => intentAudit(native, questions),
      )
    } finally {
      deadline.dispose()
    }
    if (result.kind === 'failure') {
      return {
        status: 'kept', decisionId, reason: `decision_${result.reason}`,
        message: 'The routing decision was unavailable, so the host kept this segment with you. Do it yourself now.',
      }
    }
    const mapped = mapAnswers(result, baseline, [], this.config, questions, options)
    const answer = mapped.suggestions.find(entry => entry.check === 'handoff')
    const suggestion = answer?.kind === 'suggestion' ? answer : undefined
    const option = suggestion === undefined
      ? undefined
      : options.find(entry => entry.optionKey === suggestion.value)
    if (option === undefined) {
      return {
        status: 'kept', decisionId,
        reason: suggestion === undefined ? 'continue' : 'unknown_handoff_option',
        message: 'The host kept this segment with you. Do it yourself now.',
      }
    }
    const outcome = await delegation.spawn(
      input.agent, option, decisionId, signals.turn, signals.step, input.signal,
      mapped.intent, intentLine, signals.changedFiles, 'inline',
      {
        request: input.request,
        scopePrefixes,
        budget: this.config.delegation.budget,
        artifactDir: this.config.delegation.artifactDir,
      },
    )
    return {
      status: 'delegated',
      decisionId,
      candidateId: outcome.candidateId,
      ...outcome.waitMs === undefined ? {} : { waitMs: outcome.waitMs },
      files: outcome.files,
      settlement: outcome.settlement,
      message: outcome.notice ?? 'The delegated segment finished; its reported changes are already on disk.',
    }
  }

  /**
   * Read the bounded facts this service folds from one Session. The automatic
   * execution trigger reads the same record as the loop stage, so both paths see
   * one evidence trail and neither replays a model-visible body.
   * @param session - Session whose tracked facts to read.
   * @returns the current bounded facts.
   */
  signalsOf(session: Session): SessionSignals {
    return this.signals.of(session)
  }

  /**
   * Ask the Decision which executor should carry out the parent's next segment
   * of work, before that work is generated.
   *
   * The host calls this from its `agent/pre-step` listener, after the previous
   * tool batch settled and before the step's tools, prompt, and request are
   * fixed. Nothing the parent would generate for this step exists yet, so a
   * `cheap` answer replaces work rather than a tool call: the host runs the
   * configured executor on the current conversation state, then returns one
   * settlement message that the loop includes in the resumed step. The parent
   * Agent, Session, provider, model, and effort stay unchanged.
   * @param input - calling parent Agent, the claimed step messages, step position, and cancellation.
   * @returns the mapped action; `cheap` carries the settlement text the listener hands to the step.
   */
  async routeGeneration(input: BoundaryInput): Promise<DecisionExecutionOutcome> {
    const config = this.config
    const execution = config.execution
    const route = config.decision
    const maxStateBytes = config.maxStateBytes
    const summaryBytes = config.maxToolSummaryBytes
    const client = this.client
    if (!executionEnabled(config) || execution === undefined || route === undefined
      || maxStateBytes === undefined || summaryBytes === undefined || client === undefined) {
      return { status: 'blocked', reason: 'execution_disabled' }
    }
    const session = input.agent.session
    if (session.header.origin === 'subagent') return { status: 'blocked', reason: 'subagent_session' }
    const position = {
      trigger: 'host',
      boundary: 'pre_generation',
      agentId: String(input.agent.id),
      sessionId: String(session.id),
      turn: input.turn,
      step: input.step,
    }
    const resolved = {
      execution,
      route,
      client,
      maxStateBytes,
      summaryBytes,
      delegation: config.delegation,
    }
    if (this.contextReplay !== undefined) {
      if (this.replayedSessions.has(session)) return { status: 'blocked', reason: 'context_replay_finished' }
      this.replayedSessions.add(session)
      const decisionId = `context-replay:${randomUUID()}`
      const outcome = await this.delegateBoundary(input, undefined, resolved, {
        ...position, replay: true, decisionId,
      }, decisionId, this.contextReplay)
      if (outcome.status !== 'cheap') {
        throw new HarnessError(`Context replay could not dispatch: ${outcome.reason ?? outcome.status}`, 'CONTEXT_REPLAY_DISPATCH')
      }
      return outcome
    }
    return this.decideBoundary(input, position, undefined, resolved).catch((error: unknown) => {
      const reason = error instanceof Error ? error.name : 'host_error'
      this.executionAudit({ kind: 'execution/fallback', ...position, reason, action: 'parent' })
      return { status: 'fallback', reason }
    })
  }

  /**
   * Ask the Decision which executor should carry out one pending tool batch.
   *
   * The host calls this from its `tools/pre-execute` listener for every direct
   * call of a parent Agent, before any tool body would run. The first call of one
   * parent model response opens the judgment for the whole batch; the calls that
   * follow wait for that same judgment, so no tool of the batch starts before the
   * Decision has answered. The parent model has no routing tool: it cannot
   * enable, skip, or repeat a judgment, and a `cheap` answer keeps the parent
   * request suspended while the configured executor runs the batch's work in the
   * shared workspace.
   *
   * Only objective execution constraints suppress a judgment: a disabled route, a
   * delegated child Session, the configured decision budget, the configured
   * cooldown, and a spent cheap-execution budget. Missing task facts never
   * suppress one — absent reasoning, an unknown tool, and a call that names no
   * path are serialized as `null` or as a minimal entry. Every failure, timeout,
   * unknown label, or unavailable cheap execution keeps the parent on its own
   * work and is recorded as a fault, never as a valid `strong` answer.
   * @param input - calling parent Agent, the undispatched batch, the call being prepared, step position, and cancellation.
   * @returns the mapped action; `cheap` carries the handoff text the caller returns as every call's result.
   */
  async routeExecution(input: BoundaryInput & {
    readonly batch: PendingBatchRequest
    readonly callId: string
  }): Promise<DecisionExecutionOutcome> {
    const config = this.config
    const execution = config.execution
    const route = config.decision
    const maxStateBytes = config.maxStateBytes
    const summaryBytes = config.maxToolSummaryBytes
    const client = this.client
    if (!executionEnabled(config) || execution === undefined || route === undefined
      || maxStateBytes === undefined || summaryBytes === undefined || client === undefined) {
      return { status: 'blocked', reason: 'execution_disabled' }
    }
    const session = input.agent.session
    if (session.header.origin === 'subagent') return { status: 'blocked', reason: 'subagent_session' }
    const pending = pendingBatch(session.header.cwd, input.batch, summaryBytes)
    const position = this.executionPosition(input, pending)
    const boundary = this.executionBoundary(session, input.turn, input.step)
    if (boundary.asked.has(input.callId)) {
      this.executionAudit({ kind: 'execution/duplicate', ...position, reason: 'duplicate_call' })
      return { status: 'blocked', reason: 'duplicate_call' }
    }
    boundary.asked.add(input.callId)
    if (boundary.pending !== undefined) return boundary.pending
    // One batch keeps one judgment. A host-side failure inside the judgment is
    // recorded and keeps the parent's calls, so routing never breaks a tool call.
    boundary.pending = this.decideBoundary(input, position, pending, {
      execution,
      route,
      client,
      maxStateBytes,
      summaryBytes,
      delegation: config.delegation,
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.name : 'host_error'
      this.executionAudit({ kind: 'execution/fallback', ...position, reason, action: 'parent' })
      return { status: 'fallback', reason }
    })
    return boundary.pending
  }

  /**
   * Judge one batch's pending work and settle the boundary the caller shares.
   * @param input - calling parent Agent, the undispatched batch, and cancellation.
   * @param position - audit fields naming the trigger and the pending calls.
   * @param pending - the bounded batch.
   * @param resolved - validated route, client, budgets, and cheap configuration.
   * @returns the mapped action for every call of the batch.
   */
  private async decideBoundary(
    input: BoundaryInput,
    position: Readonly<Record<string, unknown>>,
    pending: PendingBatch | undefined,
    resolved: BoundaryContext,
  ): Promise<DecisionExecutionOutcome> {
    const { execution, route, client, maxStateBytes, delegation } = resolved
    const session = input.agent.session
    const signals = this.signals.of(session)
    const run = this.executionRun(session, input.turn)
    const suppressed = this.executionSuppression(input, run)
    if (suppressed !== undefined) {
      this.executionAudit({ kind: 'execution/suppressed', ...position, reason: suppressed, ...this.executionBudget(run) })
      return { status: 'blocked', reason: suppressed }
    }
    const remainingSegments = delegation === undefined
      ? 0
      : Number.isFinite(delegation.maxPerTask)
        ? Math.max(0, delegation.maxPerTask - (this.delegation?.used(session).used ?? 0))
        : null
    // With no cheap execution left, the two labels no longer describe a choice the
    // host could carry out. This is a resource limit, recorded separately; it is
    // never a valid `strong` answer and never another native request.
    if (remainingSegments === 0) {
      this.executionAudit({
        kind: 'execution/suppressed', ...position, reason: 'cheap_budget_exhausted', ...this.executionBudget(run),
      })
      return { status: 'blocked', reason: 'cheap_budget_exhausted' }
    }
    // The task-run ledger bounds every segment, not only the current one. Once it
    // can no longer fund an executable segment the host records the resource and
    // keeps the parent without spending another native call. A shared-workspace
    // continuation reserves no report, so only a fully spent allowance stops it.
    const taskUsage = this.delegation?.taskUsage(session)
    const sharedContinuation = delegation?.continuation === 'shared_workspace'
    const reserve = delegation?.wrapUp
    const cheapTaskExhausted = taskUsage !== undefined && (sharedContinuation
      ? taskUsage.requests >= taskUsage.maxRequests || taskUsage.tokens >= taskUsage.maxTokens
      : reserve !== undefined
        && (taskUsage.maxRequests - taskUsage.requests < reserve.reserveRequests + 1
          || taskUsage.maxTokens - taskUsage.tokens < reserve.reserveTokens + 1))
    if (cheapTaskExhausted) {
      this.executionAudit({
        kind: 'execution/suppressed', ...position, reason: 'cheap_task_budget_exhausted',
        ...this.executionBudget(run), cheapRequests: taskUsage.requests, cheapTokens: taskUsage.tokens,
        cheapContinuation: sharedContinuation,
        ...reserve === undefined ? {} : { cheapReserve: reserve },
      })
      return { status: 'blocked', reason: 'cheap_task_budget_exhausted' }
    }
    const identities = this.executionIdentities(input.agent)
    const settled = signals.batches.at(-1)
    const recent = settled === undefined ? [] : settledToolMeta(settled.outcomes)
    const pendingTools = pending === undefined ? [] : pendingToolMeta(pending.calls)
    const recentReasoning = signals.lastReasoning === '' ? null : signals.lastReasoning
    const currentExecutor = currentExecutorLabel(input.agent.model.current(), delegation?.candidates[0])
    const stateInput = { currentExecutor, recentReasoning, recent, pending: pendingTools, identities }
    const questions = executionQuestions(execution.labels, identities)
    const built = executionState(stateInput, maxStateBytes)
    const submitted = JSON.stringify(built.state)
    const stateFacts = {
      stateDigest: executionStateDigest(built.state),
      stateBytes: Buffer.byteLength(submitted, 'utf8'),
      currentExecutor,
      reasoningChars: recentReasoning?.length ?? 0,
      reasoningTruncated: recentReasoning !== null && built.state['recent_reasoning'] !== recentReasoning,
      recentTools: recent.length,
      pendingTools: pendingTools.length,
      ...built.redacted ? { identityRedacted: true } : {},
    }
    // Spend the decision before the native call: a failed or timed-out judgment
    // still consumed the configured budget.
    run.decisions += 1
    run.last = { turn: input.turn, step: input.step }
    const decisionId = `decision:${randomUUID()}`
    const startedMono = performance.now()
    const startedAt = Date.now()
    const deadline = startDeadline(route.timeoutMs)
    const signal = AbortSignal.any([input.signal, deadline.signal])
    let result: NativeDecisionResult
    try {
      result = await client.decide(
        { model: route.model, state: built.state, questions },
        signal,
        input.signal,
        deadline.signal,
        undefined,
        { decisionId, stage: 'execution' },
      )
    } catch (error: unknown) {
      deadline.dispose()
      if (input.signal.aborted) {
        this.executionAudit({
          kind: 'execution/cancelled', ...position, ...stateFacts, decisionId,
          reason: 'cancelled', ...this.executionBudget(run),
        })
        return { status: 'blocked', reason: 'cancelled', decisionId }
      }
      const reason = error instanceof Error ? error.name : 'api_error'
      this.executionAudit({
        kind: 'execution/fallback', ...position, ...stateFacts, decisionId, reason,
        startedAt, blockingMs: elapsed(startedMono), action: 'parent', ...this.executionBudget(run),
      })
      return { status: 'fallback', reason, decisionId }
    }
    deadline.dispose()
    const blockingMs = elapsed(startedMono)
    const answered = {
      ...position, ...stateFacts, decisionId, startedAt, blockingMs, ...this.executionBudget(run),
    }
    if (result.kind === 'failure') {
      this.executionAudit({ kind: 'execution/fallback', ...answered, reason: result.reason, action: 'parent' })
      return { status: 'fallback', reason: result.reason, decisionId }
    }
    const choice = mapExecutionChoice(result)
    if (choice.kind === 'fault') {
      this.executionAudit({ kind: 'execution/fallback', ...answered, reason: choice.reason, action: 'parent' })
      return { status: 'fallback', reason: choice.reason, decisionId }
    }
    const label: ExecutionLabel = choice.label
    if (label === STRONG_LABEL) {
      this.executionAudit({
        kind: 'execution/strong', ...answered, label, action: 'parent', parent: this.parentIdentity(input.agent),
      })
      return { status: 'strong', decisionId, label }
    }
    if (execution.mode !== 'apply') {
      this.executionAudit({ kind: 'execution/shadow', ...answered, label, action: 'parent' })
      return { status: 'shadow', decisionId, label }
    }
    return await this.delegateBoundary(input, pending, resolved, answered, decisionId)
  }

  private async delegateBoundary(
    input: BoundaryInput,
    pending: PendingBatch | undefined,
    { execution, route, client, maxStateBytes, delegation }: BoundaryContext,
    answered: Readonly<Record<string, unknown>>,
    decisionId: string,
    replay?: ContextDispatchSnapshot,
  ): Promise<DecisionExecutionOutcome> {
    const label = CHEAP_LABEL
    const session = input.agent.session
    const signals = this.signals.of(session)
    const recentReasoning = signals.lastReasoning === '' ? null : signals.lastReasoning
    const settled = signals.batches.at(-1)
    const recent = settled === undefined ? [] : settledToolMeta(settled.outcomes)
    const delegationController = this.delegation
    const option = delegationController?.availableFor(session)[0]
    if (delegationController === undefined || delegation === undefined || option === undefined) {
      this.executionAudit({
        kind: 'execution/fallback', ...answered, label, reason: 'delegation_unavailable', action: 'parent',
      })
      return { status: 'fallback', reason: 'delegation_unavailable', decisionId, label }
    }
    const pipeline = execution.contextPipeline
    const baseTask = currentTask(session, input.messages ?? [])
    const trace = pipeline === undefined ? undefined : this.signals.contextTrajectory(session)
    const userMessages = replay?.userMessages ?? [
      ...trace?.userMessages ?? [],
      ...claimedConversation(input.messages ?? []).map(entry => entry.text),
    ]
    const task = replay?.task ?? (pipeline === undefined || userMessages.length === 0 ? baseTask : userMessages.join('\n\n'))
    const cwd = resolve(session.header.cwd ?? process.cwd())
    const changedFiles = [...replay?.changedFiles ?? signals.changedFiles]
    if (pipeline !== undefined && (task.trim() === '' || task.length > delegation.handoff.maxChars)) {
      this.executionAudit({ kind: 'execution/fallback', ...answered, label, reason: 'context_task_unavailable', action: 'parent' })
      return { status: 'fallback', reason: 'context_task_unavailable', decisionId, label }
    }
    const executor: CapturedExecutor = {
      provider: option.candidate.provider, model: option.candidate.model,
      ...option.candidate.effort === undefined ? {} : { effort: option.candidate.effort },
      allowedTools: [...delegation.childTools.allow].sort(),
      runtime: delegation.provider, continuation: delegation.continuation,
      maxRequests: delegation.budget.maxRequests, maxTokens: delegation.budget.maxTokens,
      timeoutMs: delegation.timeoutMs,
      plan: JSON.stringify({ budget: delegation.budget, wrapUp: delegation.wrapUp }),
    }
    const replayPackage = replay === undefined ? undefined : parseTaskPackage(JSON.stringify(replay.package), cwd, execution.package)
    if (replay !== undefined && (baseTask.trim() !== task.trim() || !isDeepStrictEqual(executor, replay.executor)
      || !isDeepStrictEqual(replayPackage, replay.package))) {
      throw new HarnessError('Replay requires the captured task, task package, and executor settings', 'CONTEXT_REPLAY_MISMATCH')
    }
    const experiment = pipeline?.experiment === undefined ? undefined
      : ContextExperimentRun.capture(cwd, pipeline.experiment, replay?.workspaceDigest)
    const packageForChild = delegation.continuation === 'shared_workspace'
      ? continuationPackage({ step: input.step })
      : pending === undefined
        ? generationPackage({
          task,
          recentReasoning,
          lastAssistant: signals.lastAssistant,
          recent,
          changedFiles,
          step: input.step,
        })
        : executionPackage({ recentReasoning, recent, batch: pending })
    const seed = delegation.continuation === 'shared_workspace'
      ? {
        task,
        conversation: claimedConversation(input.messages ?? []),
      }
      : undefined
    const taskPackage = replayPackage !== undefined
      ? {
        package: replayPackage,
        audit: { source: 'replay' as const, goalChars: Array.from(replayPackage.goal).length, files: replayPackage.files, requestMs: 0 },
      }
      : pending === undefined
        ? await requestTaskPackage(this.ctx, input.agent, execution.package,
          cwd, input.signal, input.requestPrefix)
        : undefined
    const selection = execution.contextSelection
    const pkg = taskPackage?.package
    if (pipeline !== undefined && pkg === undefined) {
      const reason = taskPackage?.audit.reason ?? 'context_package_unavailable'
      experiment?.write('selection.json', { decisionId, failure: reason })
      this.executionAudit({ kind: 'execution/fallback', ...answered, label, reason, action: 'parent' })
      return { status: 'fallback', reason, decisionId, label }
    }
    let exchange: NativeDecisionExchange | undefined
    const decideContext: ContextDecision = async (request) => {
      const contextDeadline = startDeadline(route.timeoutMs)
      try {
        return await client.decide(
          { model: route.model, ...request },
          AbortSignal.any([input.signal, contextDeadline.signal]),
          input.signal,
          contextDeadline.signal,
          undefined,
          { decisionId, stage: 'subagent_context',
            ...experiment === undefined ? {} : { capture: (value) => { exchange = value } } },
        )
      } catch (error: unknown) {
        if (input.signal.aborted) return { kind: 'failure', reason: 'cancelled' }
        throw error
      } finally {
        contextDeadline.dispose()
      }
    }
    let taskContext
    if (pipeline !== undefined && trace !== undefined && pkg !== undefined) {
      const trajectory = replay?.trajectory ?? trace.records
      experiment?.write('dispatch.json', replay ?? {
        version: 1, task, userMessages: userMessages.length === 0 ? [task] : userMessages,
        cutSeq: trace.cutSeq, parentSessionId: String(session.id), turn: input.turn, step: input.step,
        package: pkg, trajectory, omittedRecords: trace.omittedRecords, changedFiles,
        workspaceDigest: experiment.workspaceDigest, executor,
      } satisfies ContextDispatchSnapshot)
      const chunked = chunkContext(trajectory, pipeline.chunker)
      const scoring = await scoreContext({
        task, package: pkg, allowedTools: executor.allowedTools, units: chunked.units, maxStateBytes,
      }, pipeline.selector, decideContext)
      const meter = this.ctx.get('tokenMeter')
      if (meter === undefined && pipeline.builder.tokenizer === undefined) {
        throw new HarnessError('Context evidence budgets require tokenMeter or configured tokenizer files', 'CONTEXT_TOKEN_METER_UNAVAILABLE')
      }
      const built = buildChildContext(task, scoring, pipeline.builder, (text) => {
        if (meter === undefined) throw new Error('Context tokenizer was resolved before building')
        return meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      })
      taskContext = built.context
      experiment?.write('selection.json', {
        decisionId, replay: replay !== undefined,
        chunker: pipeline.chunker.strategy,
        includeAssistant: pipeline.chunker.includeAssistant,
        ...pipeline.chunker.strategy !== 'fixed_tokens' ? {} : { tokensPerUnit: pipeline.chunker.tokensPerUnit },
        selector: pipeline.selector,
        builder: {
          maxEvidenceTokens: pipeline.builder.maxEvidenceTokens, maxUnits: pipeline.builder.maxUnits,
          tokenizer: pipeline.builder.tokenizer?.fingerprint ?? 'dsh_estimate',
        },
        maxStateBytes, maxTrajectoryBytes: pipeline.maxTrajectoryBytes, units: chunked.units, omitted: chunked.omitted,
        scores: scoring.scores, request: scoring.request, exchange, failure: scoring.failure, decisionInputTokens: scoring.inputTokens,
        attempts: built.attempts, selectedIds: built.selectedIds, evidenceTokens: built.evidenceTokens, evidenceText: built.evidenceText,
        parentPackageRequestMs: taskPackage?.audit.requestMs,
        parentPackageUsage: taskPackage?.audit.usage,
      })
      experiment?.verifyWorkspace(cwd)
    } else if (selection !== undefined && pkg !== undefined) {
      taskContext = await selectTaskContext({
        task, pkg, evidence: this.signals.taskEvidence(session), selection, limits: delegation.handoff, maxStateBytes,
      }, decideContext)
    }
    if (taskContext !== undefined && input.signal.aborted) {
      this.executionAudit({
        kind: 'execution/cancelled', ...answered, label, reason: 'cancelled', contextSelection: taskContext.audit,
      })
      return { status: 'blocked', reason: 'cancelled', decisionId, label }
    }
    const outcome = await delegationController.spawn(
      input.agent, option, decisionId, input.turn, input.step, input.signal,
      undefined, recentReasoning ?? '', changedFiles, 'inline',
      {
        request: packageForChild.request,
        scopePrefixes: packageForChild.scopePrefixes,
        budget: delegation.budget,
        artifactDir: delegation.artifactDir,
        origin: 'host',
        ...taskPackage === undefined ? {} : {
          package: taskPackage.package, packageAudit: taskPackage.audit, restrictTools: execution.package.enabled,
        },
        ...taskContext === undefined ? {} : { taskContext },
        ...experiment === undefined ? {} : { contextExperiment: experiment },
        ...seed === undefined || taskPackage?.package !== undefined ? {} : { seed },
      },
    )
    if (outcome.status !== 'completed') {
      this.executionAudit({
        kind: 'execution/fallback', ...answered, label, action: 'parent',
        reason: outcome.reason ?? 'delegation_blocked',
      })
      return { status: 'fallback', reason: outcome.reason ?? 'delegation_blocked', decisionId, label }
    }
    const settlement = outcome.settlement
    const tools = pending === undefined
      ? ''
      : [...new Set(pending.calls.map(call => call.tool))].join('、')
    const scope = pending === undefined
      ? ''
      : [...new Set(pending.calls.flatMap(call => call.paths))].join(', ')
    const handoff = pending === undefined
      ? replay === undefined
        ? '宿主在下一次父模型生成之前接手了接下来的一段工作；这段工作没有由父模型生成。'
        : '宿主从实验快照重放了这段委派任务，以下是子 Agent 的结果。'
      : pending.calls.length === 1
        ? `宿主在派发前接手了这次工具调用（工具：${tools}；目标：${scope === '' ? '未声明路径' : scope}）。`
          + '该调用本身没有执行。'
        : `宿主在派发前接手了这一批 ${String(pending.calls.length)} 个工具调用（工具：${tools}；目标：`
          + `${scope === '' ? '未声明路径' : scope}）。这些调用本身都没有执行。`
    const message = [handoff, outcome.notice ?? ''].filter(line => line !== '').join('\n')
    this.executionAudit({
      kind: 'execution/cheap',
      packageSource: taskPackage?.audit.source ?? 'fallback',
      ...experiment === undefined ? {} : { contextExperimentDir: experiment.directory },
      ...answered,
      label,
      action: 'delegated',
      parent: this.parentIdentity(input.agent),
      executor: {
        candidateId: option.candidate.id,
        provider: option.candidate.provider,
        model: option.candidate.model,
        ...option.candidate.effort === undefined ? {} : { effort: option.candidate.effort },
      },
      ...settlement.childSessionId === undefined ? {} : { childSessionId: settlement.childSessionId },
      settlementKind: settlement.kind,
      stop: settlement.stop,
      files: settlement.files,
      delivery: {
        answerChars: settlement.delivery.answer.length,
        answerTruncated: settlement.delivery.answerTruncated,
        answerSource: settlement.delivery.answerSource,
        toolCalls: settlement.delivery.toolCalls,
        tools: settlement.delivery.tools,
      },
      acceptance: settlement.acceptance,
      ...settlement.phases === undefined ? {} : { phases: settlement.phases },
      ...settlement.wrapUp === undefined ? {} : { wrapUp: settlement.wrapUp },
      ...settlement.context === undefined ? {} : { context: settlement.context },
      ...settlement.failureType === undefined ? {} : { failureType: settlement.failureType },
      ...outcome.waitMs === undefined ? {} : { waitMs: outcome.waitMs },
    })
    return {
      status: 'cheap',
      decisionId,
      // This branch is reachable only for a valid `cheap` answer.
      label: CHEAP_LABEL,
      message,
      settlement,
      ...outcome.waitMs === undefined ? {} : { waitMs: outcome.waitMs },
    }
  }

  /**
   * Read this task run's execution-routing state, starting a fresh one when the
   * turn changed. A task run is one turn, matching the loop stage's task-run id.
   */
  private executionRun(session: Session, turn: number): ExecutionRun {
    const existing = this.executionRuns.get(session)
    if (existing !== undefined && existing.turn === turn) return existing
    const created: ExecutionRun = { turn, decisions: 0, last: undefined }
    this.executionRuns.set(session, created)
    return created
  }

  /**
   * Read one parent model response's judgment boundary, creating it on the first
   * call of the response. The boundary makes one native call per batch and lets
   * every later call of the same batch share its outcome.
   * @param session - Session whose batch boundary is read.
   * @param turn - turn that owns the batch.
   * @param step - step that owns the batch.
   * @returns the shared boundary.
   */
  private executionBoundary(session: Session, turn: number, step: number): ExecutionBoundary {
    const existing = this.executionBoundaries.get(session)
    if (existing !== undefined && existing.turn === turn && existing.step === step) return existing
    const created: ExecutionBoundary = { turn, step, asked: new Set() }
    this.executionBoundaries.set(session, created)
    return created
  }

  /** Report why the host must not submit another judgment, or undefined. */
  private executionSuppression(
    input: { readonly turn: number; readonly step: number },
    run: ExecutionRun,
  ): string | undefined {
    const execution = this.config.execution
    if (execution === undefined) return 'execution_disabled'
    if (run.decisions >= execution.maxDecisionsPerTask) return 'decision_budget_exhausted'
    if (execution.cooldownSteps > 0 && run.last !== undefined && run.last.turn === input.turn
      && input.step - run.last.step <= execution.cooldownSteps) {
      return 'cooldown'
    }
    return undefined
  }

  /** Audit fields that name the trigger, the caller, and the pending batch. */
  private executionPosition(input: BoundaryInput, pending: PendingBatch): Record<string, unknown> {
    return {
      trigger: 'host',
      boundary: 'tool_batch',
      agentId: String(input.agent.id),
      sessionId: String(input.agent.session.id),
      turn: input.turn,
      step: input.step,
      ...input.callId === undefined ? {} : { callId: input.callId },
      pendingOperation: {
        complete: pending.complete,
        calls: pending.calls.map(call => ({
          callId: call.callId,
          tool: call.tool,
          paths: call.paths,
          argumentsBytes: call.argumentsBytes,
          argumentsDigest: call.argumentsDigest,
          truncated: call.truncated,
        })),
      },
    }
  }

  /** Audit fields for the current decision and segment budgets. */
  private executionBudget(run: ExecutionRun): Record<string, unknown> {
    const execution = this.config.execution
    return {
      decisions: run.decisions,
      ...execution === undefined ? {} : { maxDecisionsPerTask: execution.maxDecisionsPerTask },
    }
  }

  /** Real parent selection recorded only in the host execution audit. */
  private parentIdentity(agent: Agent): Readonly<Record<string, unknown>> {
    const selection = agent.model.current()
    if (selection === undefined) return {}
    return {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { effort: String(selection.reasoningEffort) },
    }
  }

  /**
   * Known executor identities that free text must not carry into the Decision
   * state. Provider, model, and candidate ids are replaced; an effort value is
   * never serialized as a field, and is not text-replaced because effort ids are
   * ordinary words that also appear in unrelated prose.
   */
  private executionIdentities(agent: Agent): readonly string[] {
    const identities = new Set<string>()
    const add = (value: string | undefined): void => {
      const token = value?.trim()
      if (token !== undefined && token !== '') identities.add(token)
    }
    const selection = agent.model.current()
    if (selection !== undefined) {
      add(selection.provider)
      add(selection.model)
    }
    for (const candidate of [...this.config.candidates, ...(this.config.delegation?.candidates ?? [])]) {
      add(candidate.id)
      add(`delegate:${candidate.id}`)
      add(candidate.provider)
      add(candidate.model)
    }
    // Longest first, so one identity that contains another is replaced whole.
    return [...identities].sort((left, right) => right.length - left.length)
  }

  /** Append one host execution audit line; auditing never changes execution. */
  private executionAudit(record: Readonly<Record<string, unknown>>): void {
    const path = this.config.execution?.auditPath
    if (path === undefined) return
    try {
      appendFileSync(path, `${JSON.stringify({ time: Date.now(), ...record })}\n`)
    } catch {
      // Audit does not change execution.
    }
  }

  /**
   * Keep an adopted route switch's deadline alive for the Agent Loop's
   * admission preparation. The loop claims it through
   * `agent/step-model-admission`; the call's own `finally` disposes it when no
   * admission preparation will run.
   * @returns the retained budget, or undefined when the step kept its baseline route.
   */
  private retainAdmissionBudget(
    session: Session,
    turn: number,
    step: number,
    baseline: Readonly<ModelSelection>,
    revision: number,
    outcome: DecisionAgentLoopOutcome,
    deadline: DecisionDeadline,
    signal: AbortSignal,
  ): PendingAdmissionBudget | undefined {
    if (outcome.status !== 'applied') return undefined
    if (outcome.selection.provider === baseline.provider && outcome.selection.model === baseline.model) return undefined
    return {
      session,
      turn,
      step,
      baseline,
      selection: outcome.selection,
      revision,
      deadline,
      signal,
    }
  }

  /**
   * Hand the admission budget for one changed route to the Agent Loop. The
   * loop receives the budget's signal (fused with the turn signal) and a
   * revalidation callback, and releases both when admission settles.
   * @param input - the changed route's admission facts.
   * @returns the lease, or undefined when no Decision-owned budget applies.
   */
  claimAdmissionBudget(input: DecisionStepAdmissionInput): StepAdmissionLease | undefined {
    const session = input.agent.session
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined
      || pending.session !== session
      || pending.turn !== input.turn
      || pending.step !== input.step
      || !sameSelection(pending.selection, input.modelSelection)) return undefined
    if (this.disposed.has(input.agent) || input.signal.aborted) {
      this.disposeAdmissionBudget(session)
      return undefined
    }
    const budget = this.admissionBudgets.get(session.id)
    const owned = budget !== undefined
      && budget.session === session
      && budget.turn === input.turn
      && budget.step === input.step
      && sameSelection(budget.selection, input.modelSelection)
      ? budget
      : undefined
    if (owned !== undefined) this.admissionBudgets.delete(session.id)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      // The admission wait ends here: settle the staged record's blocking with
      // the real duration before the step proceeds. A fallback that already
      // settled the record keeps its earlier measurement.
      this.settleAdmissionWait(session, input.turn, input.step)
      // A cancelled turn never opens its step, so finalize its Decision here
      // instead of at `turn/end`: the task snapshot is captured there, and the
      // cancelled wait must already be part of it.
      if (input.signal.aborted) this.cancelAdmissionWait(session, input.turn, input.step)
      if (owned === undefined) return
      const current = this.admissionBudgets.get(session.id)
      if (current?.deadline === owned.deadline) this.admissionBudgets.delete(session.id)
      owned.deadline.dispose()
    }
    // A cancellation that races the lease handoff can end the turn before the
    // loop ever calls `release`; settle and dispose it from the turn signal so
    // the timer and the staged record are still cleaned up. `release` is
    // idempotent, so the loop's own call stays authoritative.
    if (owned !== undefined) input.signal.addEventListener('abort', release, { once: true })
    return {
      signal: owned?.signal ?? input.signal,
      revalidate: selection => this.revalidateAdmission(input, selection),
      release,
    }
  }

  /**
   * Re-read the owning Session and selection revision after one preparation
   * settled. A manual reselect invalidates the prepared call and updates the
   * staged Decision so a later preparation failure still falls back safely.
   * @param input - the admission facts captured when the lease was claimed.
   * @param selection - the selection whose preparation just settled.
   * @returns whether it is still current, was replaced, or is stale.
   */
  private revalidateAdmission(
    input: DecisionStepAdmissionInput,
    selection: Readonly<ModelSelection>,
  ): StepAdmissionUpdate {
    const session = input.agent.session
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined) return { kind: 'current' }
    if (pending.session !== session) return { kind: 'stale' }
    if (pending.turn !== input.turn || pending.step !== input.step) return { kind: 'current' }
    if (this.disposed.has(input.agent) || input.signal.aborted) return { kind: 'stale' }
    if (!sameSelection(pending.selection, selection)) return { kind: 'current' }
    const revision = this.selectionRevision(session)
    if (revision === pending.revision) return { kind: 'current' }
    const next = input.agent.model.current() ?? pending.baseline
    this.pendingLoops.set(session.id, this.reselectPending(pending, next, revision))
    const budget = this.admissionBudgets.get(session.id)
    if (budget !== undefined && budget.session === session
      && budget.turn === input.turn && budget.step === input.step) {
      this.admissionBudgets.set(session.id, {
        ...budget,
        selection: next,
        revision,
      })
    }
    return { kind: 'reselect', selection: next }
  }

  /** Replace a staged Decision's selection after the owner reselected, keeping its safe fallback. */
  private reselectPending(
    pending: PendingLoopTelemetry,
    selection: Readonly<ModelSelection>,
    revision: number,
  ): PendingLoopTelemetry {
    return {
      ...pending,
      selection,
      revision,
      appliedSwitch: false,
      telemetry: {
        ...pending.telemetry,
        outcome: 'unavailable',
        rejectionCode: 'selection_changed',
        diagnostics: [EFFORT_QUESTION, ROUTE_QUESTION].map(question => ({
          check: question === EFFORT_QUESTION ? 'effort' as const : 'route' as const,
          status: 'unavailable' as const,
          reason: 'selection_changed',
        })),
      },
    }
  }

  /**
   * Settle one staged Decision's blocking time at the end of its admission
   * wait. A changed route prepares its actual request after this Decision
   * returns; the record must carry that real wait, measured from the same
   * monotonic start, instead of the earlier value captured when the hook
   * returned. Settlement happens once: a later fallback preparation of the
   * original route, generation, or tool work is task time, not Decision
   * blocking, and a late preparation result cannot move a settled record.
   * @param session - the Session that owns the staged Decision.
   * @param turn - restrict settlement to this turn when given.
   * @param step - restrict settlement to this step when given.
   */
  private settleAdmissionWait(session: Session, turn?: number, step?: number): void {
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined || pending.session !== session) return
    if (!pending.awaitsAdmission || pending.admissionSettled === true) return
    if (turn !== undefined && pending.turn !== turn) return
    if (step !== undefined && pending.step !== step) return
    const blockingMs = elapsed(pending.startedMono)
    const endedAt = Date.now()
    this.pendingLoops.set(session.id, {
      ...pending,
      admissionSettled: true,
      telemetry: { ...pending.telemetry, blockingMs, endedAt },
      ...pending.fallback === undefined ? {} : {
        fallback: {
          ...pending.fallback,
          telemetry: { ...pending.fallback.telemetry, blockingMs, endedAt },
        },
      },
    })
  }

  /**
   * Finalize one staged Decision whose turn was cancelled during admission.
   * The step never opens, so `commitLoopTelemetry` would never record it and
   * the later `turn/end` snapshot has already been captured; record the one
   * unapplied cancellation instead. A later `turn/end` finds no staged entry
   * and records nothing twice.
   * @param session - the Session that owns the staged Decision.
   * @param turn - the cancelled turn.
   * @param step - the step whose admission was cancelled.
   */
  private cancelAdmissionWait(session: Session, turn: number, step: number): void {
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined
      || pending.session !== session
      || pending.turn !== turn
      || pending.step !== step) return
    this.pendingLoops.delete(session.id)
    const telemetry = {
      ...pending.telemetry,
      outcome: 'unavailable' as const,
      rejectionCode: 'cancelled',
      diagnostics: [EFFORT_QUESTION, ROUTE_QUESTION].map(question => ({
        check: question === EFFORT_QUESTION ? 'effort' as const : 'route' as const,
        status: 'unavailable' as const,
        reason: 'cancelled',
      })),
    }
    queueMicrotask(() => { this.recordLoopTelemetry(session, telemetry) })
  }

  /** Dispose a retained admission budget without touching the staged Decision. */
  private disposeAdmissionBudget(session: Session, turn?: number, step?: number): void {
    const budget = this.admissionBudgets.get(session.id)
    if (budget === undefined || budget.session !== session) return
    if (turn !== undefined && budget.turn !== turn) return
    if (step !== undefined && budget.step !== step) return
    // A budget still retained when its step or turn closes never reached the
    // loop's own release; settle the Decision that owns this budget, never a
    // different step's staged one.
    this.settleAdmissionWait(session, budget.turn, budget.step)
    this.admissionBudgets.delete(session.id)
    budget.deadline.dispose()
  }

  /**
   * Retain one task-start outcome for the Agent's first later loop request.
   * @param agent - Agent created for the routed task.
   * @param outcome - resolved selection and diagnostics.
   */
  bindTaskStart(agent: DecisionAgentLoopInput['agent'], outcome: DecisionTaskStartOutcome): void {
    this.taskStart.set(agent, outcome)
  }

  /**
   * Claim the retained task-start outcome exactly once.
   * @param agent - Agent whose first request is starting.
   * @returns the retained outcome, or undefined when this Agent has none left.
   */
  claimTaskStart(agent: DecisionAgentLoopInput['agent']): DecisionTaskStartOutcome | undefined {
    const outcome = this.taskStart.get(agent)
    this.taskStart.delete(agent)
    return outcome
  }

  /**
   * Forget every staged result for an Agent whose tree is gone. The plugin
   * calls this from `agent/disposed`; a host that disposes outside that event
   * calls it directly.
   * @param agent - the disposed Agent; its live Session is no longer valid.
   */
  forgetAgent(agent: DecisionLoopAgent): void {
    this.disposed.add(agent)
    this.disposeAdmissionBudget(agent.session)
    this.pendingLoops.delete(agent.session.id)
  }

  /**
   * Revert one step whose adopted automatic switch could not prepare its
   * actual request. Returns the selection the step must use instead when this
   * Decision owns the failed switch; otherwise undefined leaves the failure
   * terminal. The staged fallback is consumed, so a step reverts at most once,
   * and a reverted switch spends no quota and is never recorded as applied.
   * @param input - the failed selection and the step that adopted it.
   * @returns the fallback selection, or undefined when this Decision cannot safely revert.
   */
  fallbackStepSelection(input: DecisionStepFallbackInput): Readonly<ModelSelection> | undefined {
    const session = input.agent.session
    // The target's preparation just ended (failed or spent the shared
    // budget), so this is where the Decision's blocking truly stops. Settle
    // before choosing the fallback record so it carries the real wait; the
    // original route's later preparation is task time.
    this.settleAdmissionWait(session, input.turn, input.step)
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined
      || pending.session !== session
      || pending.turn !== input.turn
      || pending.step !== input.step
      || pending.fallback === undefined
      || !sameSelection(pending.selection, input.modelSelection)) return undefined
    if (this.disposed.has(input.agent) || input.signal.aborted) return undefined
    if (this.selectionRevision(session) !== pending.revision) {
      // A user reselection made while the target prepared wins over the stale
      // fallback, exactly as it would have won inside the Decision wait.
      const selection = input.agent.model.current() ?? pending.baseline
      const { fallback: _fallback, ...rest } = pending
      this.pendingLoops.set(session.id, {
        ...rest,
        selection,
        appliedSwitch: false,
        telemetry: {
          ...pending.telemetry,
          outcome: 'unavailable',
          rejectionCode: 'selection_changed',
          diagnostics: [EFFORT_QUESTION, ROUTE_QUESTION].map(question => ({
            check: question === EFFORT_QUESTION ? 'effort' as const : 'route' as const,
            status: 'unavailable' as const,
            reason: 'selection_changed',
          })),
        },
      })
      return selection
    }
    const { selection, telemetry } = pending.fallback
    const settled = input.reason === 'prepare_timeout'
      ? {
        ...telemetry,
        rejectionCode: 'timeout',
        diagnostics: telemetry.diagnostics?.map(diagnostic => diagnostic.check === 'route'
          ? { ...diagnostic, reason: 'timeout' }
          : diagnostic),
      }
      : telemetry
    const { fallback: _fallback, ...rest } = pending
    this.pendingLoops.set(session.id, {
      ...rest,
      selection,
      appliedSwitch: false,
      telemetry: settled,
    })
    return selection
  }

  /** Current count of observed manual model-selection revisions for one Session. */
  private selectionRevision(session: Session): number {
    return this.selectionRevisions.get(session) ?? 0
  }

  /** Re-read the owner's state after a wait without applying the native answer. */
  private loopWaitOutcome(
    input: DecisionAgentLoopInput,
    session: Session,
    baseline: Readonly<ModelSelection>,
    revision: number,
  ): LoopWaitOutcome {
    if (this.disposed.has(input.agent)) return { kind: 'stale' }
    if (input.agent.session !== session || input.agent.session.id !== session.id) return { kind: 'stale' }
    // Only a recorded owner selection makes the wait stale. The Agent's current
    // value may differ from the waterfall selection because another resolver
    // chose it; comparing values would mistake that for a reselection.
    if (this.selectionRevision(session) !== revision) {
      return { kind: 'reselect', selection: input.agent.model.current() ?? baseline }
    }
    return { kind: 'valid' }
  }

  /** Leave a step whose Decision belongs to a replaced or disposed Agent. */
  private staleLoopOutcome(
    baseline: Readonly<ModelSelection>,
    blockingMs: number,
  ): DecisionAgentLoopOutcome {
    // The Agent or its Session is gone, so the step keeps the waterfall
    // selection it entered with instead of reading the replaced owner's value.
    return {
      selection: baseline,
      status: 'disabled',
      suggestions: [],
      blockingMs,
    }
  }

  /**
   * Throw the caller's cancellation reason after settling the started Decision
   * wait. A still-valid original Session receives one unapplied cancellation
   * record; a replaced or disposed Agent leaves no record behind.
   */
  private throwIfCancelled(args: {
    readonly input: DecisionAgentLoopInput
    readonly session: Session
    readonly revision: number
    readonly baseline: Readonly<ModelSelection>
    readonly decisionId: string
    readonly startedMono: number
    readonly startedAt: number
    readonly usage?: { readonly inputTokens: number } | undefined
    /** Overrides the measured blocking time when host execution time is reported separately. */
    readonly blockingMs?: number | undefined
  }): void {
    if (!args.input.signal.aborted) return
    this.cancelLoopWait(args)
    throw args.input.signal.reason
  }

  /** Record one cancelled Decision wait without changing the step's selection. */
  private cancelLoopWait(args: {
    readonly input: DecisionAgentLoopInput
    readonly session: Session
    readonly revision: number
    readonly baseline: Readonly<ModelSelection>
    readonly decisionId: string
    readonly startedMono: number
    readonly startedAt: number
    readonly usage?: { readonly inputTokens: number } | undefined
    readonly blockingMs?: number | undefined
  }): void {
    if (this.loopWaitOutcome(args.input, args.session, args.baseline, args.revision).kind === 'stale') return
    const route = this.config.decision
    /* v8 ignore next -- resolveAgentLoopStep established the route before the wait. */
    if (route === undefined) return
    const telemetry = loopTelemetryRecord({
      decisionId: args.decisionId,
      turn: args.input.turn,
      step: args.input.step,
      route,
      startedAt: args.startedAt,
      blockingMs: args.blockingMs ?? elapsed(args.startedMono),
      usage: args.usage,
      outcome: 'unavailable',
      rejectionCode: 'cancelled',
      diagnostics: [EFFORT_QUESTION, ROUTE_QUESTION].map(question => ({
        check: question === EFFORT_QUESTION ? 'effort' as const : 'route' as const,
        status: 'unavailable' as const,
        reason: 'cancelled',
      })),
    })
    queueMicrotask(() => { this.recordLoopTelemetry(args.session, telemetry) })
  }

  /**
   * Materialize a failed loop call after checking whether the owner reselected
   * while the capability lookup or native request was pending. A reselect wins
   * over the fallback but keeps the original failure reason.
   */
  private failLoopAfterWait(args: {
    readonly input: DecisionAgentLoopInput
    readonly session: Session
    readonly baseline: Readonly<ModelSelection>
    readonly revision: number
    readonly decisionId: string
    readonly startedMono: number
    readonly startedAt: number
    readonly checks: readonly string[]
    readonly reason: string
    readonly blockingMs?: number
  }): DecisionAgentLoopOutcome {
    const blockingMs = args.blockingMs ?? elapsed(args.startedMono)
    const wait = this.loopWaitOutcome(args.input, args.session, args.baseline, args.revision)
    if (wait.kind === 'stale') return this.staleLoopOutcome(args.baseline, blockingMs)
    return this.failLoopStep({
      input: args.input,
      decisionId: args.decisionId,
      startedMono: args.startedMono,
      startedAt: args.startedAt,
      checks: args.checks,
      reason: args.reason,
      blockingMs,
      selection: wait.kind === 'reselect' ? wait.selection : args.baseline,
      status: wait.kind === 'reselect' ? 'disabled' : 'fallback',
    })
  }

  /** Materialize one failed or unusable loop call as the step's baseline. */
  private failLoopStep(args: {
    readonly input: DecisionAgentLoopInput
    readonly decisionId: string
    readonly startedMono: number
    readonly startedAt: number
    readonly checks: readonly string[]
    readonly reason: string
    readonly blockingMs?: number | undefined
    readonly selection?: Readonly<ModelSelection> | undefined
    readonly status?: 'fallback' | 'disabled' | undefined
    readonly usage?: { readonly inputTokens: number } | undefined
  }): DecisionAgentLoopOutcome {
    const { input } = args
    const selection = args.selection ?? input.selection
    const route = this.config.decision
    /* v8 ignore next -- resolveAgentLoopStep established the route before any failure. */
    if (route === undefined) return disabledLoopOutcome(selection)
    const blocking = args.blockingMs ?? elapsed(args.startedMono)
    // Intent clarity is an observation, not an actionable suggestion; a native
    // failure leaves it unread.
    const actionable = args.checks.filter(check => check !== INTENT_QUESTION)
    const diagnostics = actionable.map(check => ({
      check: check === EFFORT_QUESTION ? 'effort' as const : check === HANDOFF_QUESTION ? 'handoff' as const : 'route' as const,
      status: 'unavailable' as const,
      reason: args.reason,
    }))
    const telemetry = loopTelemetryRecord({
      decisionId: args.decisionId,
      turn: input.turn,
      step: input.step,
      route,
      startedAt: args.startedAt,
      blockingMs: blocking,
      usage: args.usage,
      outcome: 'unavailable',
      rejectionCode: args.reason,
      diagnostics,
    })
    this.stageLoopTelemetry(input.agent, input.turn, input.step, telemetry, false, args.startedMono, {
      baseline: selection,
      selectionBefore: input.selection,
      selection,
      revision: this.selectionRevision(input.agent.session),
    })
    return {
      selection,
      status: args.status ?? 'fallback',
      decisionId: args.decisionId,
      telemetry,
      suggestions: actionable.map(check => ({
        check: check === EFFORT_QUESTION ? 'effort' : check === HANDOFF_QUESTION ? 'handoff' : 'route',
        kind: 'unavailable',
        reason: args.reason,
      })),
      ...args.checks.includes(INTENT_QUESTION) ? { intent: 'unavailable' as const } : {},
      blockingMs: blocking,
    }
  }

  /**
   * Apply the mapped answers for this step. An effort may change the current
   * route; a route suggestion applies only in apply mode after the target
   * passes every same-provider eligibility check. A blocked route never stops
   * an independent, legal effort on the current model.
   *
   * Every asynchronous target precheck settles before an answer is adopted or
   * accounted for: cancellation, a replaced Session, and an owner reselection
   * made during the wait all win over the stale answer. A suggestion that
   * never applies spends no switch quota.
   */
  private async finishLoopStep(
    input: DecisionAgentLoopInput,
    session: Session,
    baseline: Readonly<ModelSelection>,
    revision: number,
    decisionId: string,
    startedMono: number,
    startedAt: number,
    result: Extract<NativeDecisionResult, { kind: 'success' }>,
    suggestions: readonly DecisionSuggestion[],
    intent: DecisionIntentClarity | undefined,
    catalog: RoutingCatalog,
    signal: AbortSignal,
    delegationOptions: readonly DelegationOption[],
  ): Promise<DecisionAgentLoopOutcome> {
    const route = this.config.decision
    /* v8 ignore next -- resolveAgentLoopStep established the route before any success. */
    if (route === undefined) return disabledLoopOutcome(baseline)
    const applyMode = this.config.mode === 'apply'
    const effort = suggestions.find(
      (suggestion): suggestion is Extract<DecisionSuggestion, { kind: 'suggestion' }> =>
        suggestion.check === 'effort'
        && suggestion.kind === 'suggestion'
        && catalog.baselineEfforts.some(entry => entry.id === suggestion.value),
    )
    const routeSuggestion = suggestions.find(
      (suggestion): suggestion is Extract<DecisionSuggestion, { kind: 'suggestion' }> =>
        suggestion.check === 'route' && suggestion.kind === 'suggestion',
    )
    const handoffSuggestion = suggestions.find(
      (suggestion): suggestion is Extract<DecisionSuggestion, { kind: 'suggestion' }> =>
        suggestion.check === 'handoff' && suggestion.kind === 'suggestion',
    )

    // Delegation has explicit priority over an in-place switch: the Decision
    // selected a model to execute the declared segment, and the parent keeps
    // its own model. Both actions never describe one piece of work at a time.
    let delegation: DecisionDelegationOutcome | undefined
    let delegated = false
    let resumedSelection: Readonly<ModelSelection> | undefined
    if (handoffSuggestion !== undefined) {
      const option = delegationOptions.find(entry => entry.optionKey === handoffSuggestion.value)
      if (option === undefined) {
        delegation = {
          status: 'blocked',
          candidateId: handoffSuggestion.value,
          provider: handoffSuggestion.provider,
          model: handoffSuggestion.model,
          reason: 'unknown_handoff_option',
        }
      } else if (!applyMode || this.config.delegation?.mode !== 'apply') {
        delegation = this.delegation?.shadow(option)
      } else if (this.delegation !== undefined) {
        this.throwIfCancelled({
          input,
          session,
          revision,
          baseline: input.selection,
          decisionId,
          startedMono,
          startedAt,
          usage: result.usage,
        })
        const wait = this.loopWaitOutcome(input, session, input.selection, revision)
        if (wait.kind === 'stale') return this.staleLoopOutcome(input.selection, elapsed(startedMono))
        if (wait.kind === 'reselect') {
          return this.failLoopStep({
            input,
            decisionId,
            startedMono,
            startedAt,
            checks: suggestions.map(suggestion => suggestion.check),
            reason: 'selection_changed',
            blockingMs: elapsed(startedMono),
            selection: wait.selection,
            status: 'disabled',
            usage: result.usage,
          })
        }
        delegation = await this.delegation.spawn(
          input.agent, option, decisionId, input.turn, input.step, input.signal, intent,
          this.signals.of(session).lastAssistant,
          this.signals.of(session).changedFiles,
        )
        delegated = delegation.status === 'completed'
        if (delegated) {
          // The parent remains suspended during host execution; cancellation
          // and owner reselection still take precedence when it resumes.
          this.throwIfCancelled({
            input,
            session,
            revision,
            baseline: input.selection,
            decisionId,
            startedMono,
            startedAt,
            usage: result.usage,
            blockingMs: Math.max(0, elapsed(startedMono) - (delegation.waitMs ?? 0)),
          })
          const resumed = this.loopWaitOutcome(input, session, input.selection, revision)
          if (resumed.kind === 'stale') return this.staleLoopOutcome(input.selection, elapsed(startedMono))
          if (resumed.kind === 'reselect') resumedSelection = resumed.selection
        }
      }
    }
    const handoffSelected = handoffSuggestion !== undefined

    // A one-step candidate lease has expired by this step; a handoff does not
    // renew it, so the parent's own step returns to the home baseline. A
    // manual reselection made during host execution wins over that baseline.
    let selection: Readonly<ModelSelection> = resumedSelection ?? baseline
    let applied = delegated
    let appliedSwitch = false
    let routeBlocked: string | undefined
    if (!handoffSelected && routeSuggestion !== undefined && applyMode && this.config.modelSwitch === 'apply') {
      const eligibility = await this.routeSwitchEligibility({
        input,
        session,
        baseline,
        suggestion: routeSuggestion,
        candidates: catalog.candidates,
        signal,
      })
      // Every asynchronous precheck has settled: re-confirm cancellation, the
      // Session identity, and the manual-selection revision before this step
      // adopts an answer or accounts for a switch.
      this.throwIfCancelled({
        input,
        session,
        revision,
        baseline,
        decisionId,
        startedMono,
        startedAt,
        usage: result.usage,
      })
      const wait = this.loopWaitOutcome(input, session, baseline, revision)
      if (wait.kind === 'stale') return this.staleLoopOutcome(baseline, elapsed(startedMono))
      if (wait.kind === 'reselect') {
        // The owner changed the selection while the target prechecks ran; the
        // step uses that choice, never the stale answers, and the reported
        // usage keeps its record. A blocked precheck keeps its own reason.
        return this.failLoopStep({
          input,
          decisionId,
          startedMono,
          startedAt,
          checks: suggestions.map(suggestion => suggestion.check),
          reason: eligibility.reason ?? 'selection_changed',
          blockingMs: elapsed(startedMono),
          selection: wait.selection,
          status: 'disabled',
          usage: result.usage,
        })
      }
      if (eligibility.reason === undefined && !signal.aborted) {
        selection = eligibility.selection
        applied = true
        // The route actually changes only when the step was not already on the
        // candidate. Re-authorizing the same candidate spends no budget.
        appliedSwitch = !sameSelection(selection, input.selection)
      } else {
        // A deadline that expired during the precheck keeps the effective
        // selection instead of adopting a target that was never proven in time.
        routeBlocked = eligibility.reason ?? 'timeout'
      }
    }
    // A switch selects the target's own effort or adapter default; the previous
    // route's effort answer never carries over.
    const applyEffort = !applied
      && !handoffSelected
      && applyMode
      && this.config.effortSelection === 'apply'
      && effort !== undefined
    if (applyEffort) {
      selection = {
        provider: baseline.provider,
        model: baseline.model,
        reasoningEffort: brandString<ReasoningEffortId>(effort.value),
      }
      applied = true
    }

    // Host execution and acceptance hold the parent after the native call and
    // are reported separately from Decision blocking time.
    const blockingMs = Math.max(0, elapsed(startedMono) - (delegation?.waitMs ?? 0))
    const diagnostics = suggestionDiagnostics(suggestions)
    if (routeBlocked !== undefined && routeSuggestion !== undefined) {
      const index = diagnostics.findIndex(diagnostic => diagnostic.check === 'route')
      if (index >= 0) {
        diagnostics[index] = {
          check: 'route',
          status: 'abstained',
          optionId: routeSuggestion.value,
          reason: routeBlocked,
        }
      }
    }
    const anySuggestion = suggestions.some(suggestion => suggestion.kind === 'suggestion')
    const anyAbstain = suggestions.some(suggestion => suggestion.kind === 'abstain')
    const anyUnavailable = suggestions.some(suggestion => suggestion.kind === 'unavailable')
    const intentUnavailable = intent === 'unavailable'
    const delegationBlocked = delegation?.status === 'blocked'
    if (delegationBlocked && handoffSuggestion !== undefined) {
      const index = diagnostics.findIndex(diagnostic => diagnostic.check === 'handoff')
      if (index >= 0) {
        diagnostics[index] = {
          check: 'handoff',
          status: 'unavailable',
          optionId: handoffSuggestion.value,
          reason: delegation?.reason ?? 'delegation_blocked',
        }
      }
    }
    const outcome: DecisionTelemetryRecord['outcome'] = applied
      ? 'applied'
      : delegationBlocked
        ? 'unavailable'
        : anySuggestion
          ? 'shadow'
          : intentUnavailable || anyUnavailable
            ? 'unavailable'
            : anyAbstain ? 'abstained' : 'shadow'
    const rejectionCode = applied
      ? delegated ? undefined : suggestions.find(suggestion => suggestion.kind === 'unavailable')?.reason
      : delegationBlocked
        ? delegation?.reason
        : routeBlocked
          ?? suggestions.find(suggestion => suggestion.kind === 'unavailable')?.reason
          ?? (intentUnavailable ? 'intent_unavailable' : undefined)
    const telemetry = loopTelemetryRecord({
      decisionId,
      turn: input.turn,
      step: input.step,
      route,
      startedAt,
      blockingMs,
      usage: result.usage,
      outcome,
      rejectionCode,
      diagnostics,
    })
    // An applied switch may still fail when the loop prepares the actual
    // request. If it does, the step keeps the baseline route; the independent
    // effort answer then belongs to that route, exactly as when a precheck
    // blocks the switch before adoption.
    const fallbackEffort = appliedSwitch
      && applyMode
      && this.config.effortSelection === 'apply'
      && effort !== undefined
    const fallback = appliedSwitch && routeSuggestion !== undefined
      ? {
        selection: fallbackEffort
          ? {
            provider: baseline.provider,
            model: baseline.model,
            reasoningEffort: brandString<ReasoningEffortId>(effort.value),
          }
          : baseline,
        telemetry: loopTelemetryRecord({
          decisionId,
          turn: input.turn,
          step: input.step,
          route,
          startedAt,
          blockingMs,
          usage: result.usage,
          outcome: fallbackEffort ? 'applied' : 'shadow',
          rejectionCode: 'target_prepare_failed',
          diagnostics: diagnostics.map((diagnostic): DecisionDiagnostic => diagnostic.check === 'route'
            ? {
              check: 'route',
              status: 'abstained',
              optionId: routeSuggestion.value,
              reason: 'target_prepare_failed',
            }
            : diagnostic),
        }),
      }
      : undefined
    this.stageLoopTelemetry(input.agent, input.turn, input.step, telemetry, appliedSwitch, startedMono, {
      baseline,
      selectionBefore: input.selection,
      selection,
      revision,
    }, fallback)
    return {
      selection,
      status: applied
        ? 'applied'
        : delegationBlocked
          ? 'fallback'
          : anySuggestion || outcome === 'shadow'
            ? 'shadow'
            : 'fallback',
      decisionId,
      telemetry,
      suggestions,
      ...intent === undefined ? {} : { intent },
      ...delegation === undefined ? {} : { delegation },
      blockingMs,
    }
  }

  /**
   * Check every condition that must hold before an automatic same-provider
   * route switch. Each capability wait is bounded by the step's shared
   * deadline and cancellation signal, even when an adapter ignores it, and a
   * late result is released instead of adopted. Any missing capability keeps
   * the current route and returns the reason recorded in diagnostics. Target
   * preparation runs here, before the hook returns, so a failure leaves the
   * loop's tools, prompt, input admission, and main request untouched.
   */
  private async routeSwitchEligibility(args: {
    readonly input: DecisionAgentLoopInput
    readonly session: Session
    readonly baseline: Readonly<ModelSelection>
    readonly suggestion: Extract<DecisionSuggestion, { kind: 'suggestion' }>
    readonly candidates: readonly ResolvedCandidate[]
    readonly signal: AbortSignal
  }): Promise<RouteSwitchEligibility> {
    const { input, session, baseline, suggestion, signal } = args
    const candidate = args.candidates.find(entry => entry.id === suggestion.value)
    if (candidate === undefined) return { reason: 'unknown_candidate' }
    if (candidate.provider !== baseline.provider) return { reason: 'cross_provider_shadow' }
    const limits = this.config.modelSwitchLimits
    // The step already runs on this candidate: re-authorizing it continues the
    // same episode, changes no route, and spends no quota.
    const alreadyOnTarget = candidate.provider === input.selection.provider
      && candidate.model === input.selection.model
    // A task run spends its budget from zero: maxPerTask 0 blocks the first
    // attempt, and only a switch whose step actually opened is counted.
    const run = this.switchRuns.get(session)
    const inTaskRun = run !== undefined && run.turn === input.turn
    if (!alreadyOnTarget && (inTaskRun ? run.count : 0) >= limits.maxPerTask) {
      return { reason: 'switch_quota_exhausted' }
    }
    if (!alreadyOnTarget
      && inTaskRun
      && limits.cooldownSteps > 0
      && input.step - run.lastStep <= limits.cooldownSteps) {
      return { reason: 'switch_cooldown' }
    }
    const target: Readonly<ModelSelection> = {
      provider: candidate.provider,
      model: candidate.model,
      ...candidate.effort === undefined
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(candidate.effort) },
    }

    let info
    try {
      info = await settleWithCancellation(
        this.ctx.llm.resolveModelInfo(candidate.provider, candidate.model, signal),
        signal,
      )
    } catch {
      return this.targetFailure(signal, 'target_unavailable')
    }

    // Prepare the target before judging the request: the prepared generation's
    // capability facts are the ones the step's own request would receive.
    let prepared
    try {
      prepared = await settleWithCancellation(this.ctx.llm.prepareCall(target, signal), signal)
    } catch {
      return this.targetFailure(signal, 'target_prepare_failed')
    }
    const inputModalities = prepared.inputModalities ?? info.inputModalities
    if (inputModalities === undefined) return { reason: 'modality_unknown' }
    if (!inputModalities.includes('text')) return { reason: 'modality_incompatible' }
    // The next request's own content must map onto the target's declared
    // modalities. A live image would be projected to placeholder text for a
    // text-only target, so the switch would change what the model receives.
    const needsImage = messagesNeedImage(input.messages) || messagesNeedImage(session.deriveMessages())
    if (needsImage && !inputModalities.includes('image')) {
      return { reason: 'input_modality_incompatible' }
    }
    const contextWindow = prepared.context?.contextWindow ?? info.context?.contextWindow
    if (contextWindow === undefined) return { reason: 'context_unknown' }

    const tools = this.ctx.get('tools')
    let schemas: readonly ToolSchema[] = []
    if (tools !== undefined) {
      // The step will declare the target's tool set. Resolving it is necessary
      // but not proof: the target must also activate every tool the current
      // route would, or the step silently loses capability the plan relies on.
      const schemasFor = async (selection: Readonly<ModelSelection>): Promise<readonly ToolSchema[]> => {
        const toolSet = await settleWithCancellation(
          tools.resolve({ agent: input.agent, modelSelection: selection, signal }),
          signal,
          // A late activation still owns registrations; release it.
          (late) => { late.dispose() },
        )
        try {
          return tools.schemas(input.agent, toolSet)
        } finally {
          toolSet.dispose()
        }
      }
      let current: readonly ToolSchema[]
      let targetSchemas: readonly ToolSchema[]
      try {
        current = await schemasFor(baseline)
        targetSchemas = await schemasFor(target)
      } catch {
        return this.targetFailure(signal, 'tools_incompatible')
      }
      if (!current.every(schema => targetSchemas.some(entry => entry.name === schema.name))) {
        return { reason: 'tools_incomplete' }
      }
      schemas = targetSchemas
    }

    const meter = this.ctx.get('tokenMeter')
    if (meter === undefined) return { reason: 'context_unknown' }
    let pressure: number
    let inputTokens: number
    try {
      // Size the next request under the target route: its tools and its image
      // pricing apply to the sent history exactly as they will to the request.
      pressure = meter.measure(session, {
        config: {
          provider: target.provider,
          model: target.model,
          ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
        },
        ...schemas.length === 0 ? {} : { tools: [...schemas] },
      }).totalTokens
      // Claimed-but-unadmitted input is not part of the measured surface yet.
      inputTokens = input.messages.reduce((sum, message) => sum + meter.estimateMessage(message), 0)
    } catch {
      return { reason: 'context_unknown' }
    }
    if (pressure + inputTokens + limits.reserveTokens > contextWindow) {
      return { reason: 'context_insufficient' }
    }
    return { selection: target }
  }

  /**
   * Distinguish an external cancellation from a target capability failure.
   * External cancellation is settled and rethrown by the caller once every
   * precheck has ended; a shared deadline abort is the Decision's own timeout.
   */
  private targetFailure(
    signal: AbortSignal,
    reason: string,
  ): { readonly reason: string; readonly selection?: undefined } {
    return { reason: signal.aborted ? 'timeout' : reason }
  }

  /**
   * Record one applied automatic switch for the current task run. A candidate
   * selected again while the previous step already ran on it continues the
   * same episode and spends no new quota.
   */
  private recordSwitch(session: Session, turn: number, step: number, continues: boolean): void {
    this.lastSwitches.set(session, { turn, step })
    const run = this.switchRuns.get(session)
    if (continues && run !== undefined && run.turn === turn) {
      this.switchRuns.set(session, { turn, count: run.count, lastStep: step })
      return
    }
    this.switchRuns.set(session, run === undefined || run.turn !== turn
      ? { turn, count: 1, lastStep: step }
      : { turn, count: run.count + 1, lastStep: step })
  }

  /**
   * The Session's home route. The first observed non-candidate selection is
   * remembered; under one-step authorization a candidate selection is replaced
   * by it before the next Decision is built. A Session that starts on a
   * candidate has no observable original route and keeps that route as home.
   */
  private policyBaseline(session: Session, actual: Readonly<ModelSelection>): Readonly<ModelSelection> {
    const known = this.homeSelections.get(session)
    if (known === undefined) {
      // A Session that starts on a candidate has no observable original route;
      // the first non-candidate selection it reaches becomes home instead.
      if (!this.isCandidateSelection(actual)) this.homeSelections.set(session, actual)
      return actual
    }
    return this.config.modelSwitchLimits.oneStep && this.isCandidateSelection(actual) ? known : actual
  }

  /** Whether one selection names a configured candidate route. */
  private isCandidateSelection(selection: Readonly<ModelSelection>): boolean {
    return this.config.candidates.some(candidate =>
      candidate.provider === selection.provider && candidate.model === selection.model)
  }

  /**
   * Take a failed one-step candidate step back to the home route before the
   * next Decision. A batch with any failed tool call or failing test is enough;
   * the host never waits for the parent to notice the failure. The escalation
   * makes no native call and is recorded as an abstained Decision with
   * `auto_escalated`, so its cost and reason stay visible.
   */
  private autoEscalation(
    input: DecisionAgentLoopInput,
    session: Session,
    home: Readonly<ModelSelection>,
  ): DecisionAgentLoopOutcome | undefined {
    const limits = this.config.modelSwitchLimits
    if (!limits.oneStep || !limits.escalateOnFailure) return undefined
    if (!this.isCandidateSelection(input.selection)) return undefined
    const last = this.lastSwitches.get(session)
    if (last === undefined || last.turn !== input.turn || last.step !== input.step - 1) return undefined
    const batch = this.signals.of(session).batches.find(entry => entry.step === last.step)
    if (batch === undefined) return undefined
    const failed = batch.outcomes.some(outcome => !outcome.ok || (outcome.tests?.failed ?? 0) > 0)
    if (!failed) return undefined
    this.lastSwitches.delete(session)
    const run = this.escalationRuns.get(session)
    this.escalationRuns.set(session, run === undefined || run.turn !== input.turn
      ? { turn: input.turn, count: 1 }
      : { turn: input.turn, count: run.count + 1 })
    const decisionId = `decision:${randomUUID()}`
    const now = Date.now()
    const telemetry: DecisionTelemetryRecord = {
      decisionId,
      taskRunId: `turn:${String(input.turn)}`,
      stage: 'agent_loop',
      step: input.step,
      provider: this.config.decision?.provider ?? 'unknown',
      model: this.config.decision?.model ?? 'unknown',
      usageStatus: 'missing',
      startedAt: now,
      endedAt: now,
      blockingMs: 0,
      blocking: false,
      outcome: 'abstained',
      rejectionCode: 'auto_escalated',
      diagnostics: [{ check: 'route', status: 'abstained', reason: 'auto_escalated' }],
    }
    this.recordLoopTelemetry(session, telemetry)
    return {
      selection: home,
      status: 'fallback',
      decisionId,
      telemetry,
      suggestions: [],
      blockingMs: 0,
    }
  }

  /** Hold one loop Decision until the step it describes is admitted or the turn closes. */
  private stageLoopTelemetry(
    agent: DecisionAgentLoopInput['agent'],
    turn: number,
    step: number,
    telemetry: DecisionTelemetryRecord,
    appliedSwitch: boolean,
    startedMono: number,
    context: {
      readonly baseline: Readonly<ModelSelection>
      /** Agent selection before this step's policy baseline was resolved. */
      readonly selectionBefore: Readonly<ModelSelection>
      readonly selection: Readonly<ModelSelection>
      readonly revision: number
    },
    fallback?: PendingLoopTelemetry['fallback'],
  ): void {
    this.pendingLoops.set(agent.session.id, {
      session: agent.session,
      turn,
      step,
      ...context,
      startedMono,
      awaitsAdmission: appliedSwitch,
      telemetry,
      appliedSwitch,
      ...fallback === undefined ? {} : { fallback },
    })
  }

  /** Commit a staged Decision because its step opened with the resolved selection. */
  private commitLoopTelemetry(session: Session, turn: number, step: number): void {
    // Admission ends before the step opens; an unclaimed budget is stale.
    this.disposeAdmissionBudget(session, turn, step)
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined
      || pending.session !== session
      || pending.turn !== turn
      || pending.step !== step) return
    this.pendingLoops.delete(session.id)
    // Only a switch whose step opened counts against the task run's budget.
    if (pending.appliedSwitch) {
      this.recordSwitch(session, turn, step, this.isCandidateSelection(pending.selectionBefore))
    }
    // Session events publish synchronously; a record appended from this
    // observer would reenter the open append, so settle it on the next microtask.
    queueMicrotask(() => { this.recordLoopTelemetry(session, pending.telemetry) })
  }

  /** Record a staged Decision for a step that never opened, without an applied outcome. */
  private rejectLoopTelemetry(session: Session, turn: number, reason: TurnEndReason): void {
    // The turn closes admission too: a budget the loop never claimed is stale.
    this.disposeAdmissionBudget(session, turn)
    const pending = this.pendingLoops.get(session.id)
    if (pending === undefined || pending.session !== session || pending.turn !== turn) return
    this.pendingLoops.delete(session.id)
    const telemetry = reason.kind === 'aborted'
      // A cancellation during admission keeps the owner's cancel cause; the
      // Decision owns no applied outcome for a step that never opened.
      ? {
        ...pending.telemetry,
        outcome: 'unavailable' as const,
        rejectionCode: 'cancelled',
        diagnostics: [EFFORT_QUESTION, ROUTE_QUESTION].map(question => ({
          check: question === EFFORT_QUESTION ? 'effort' as const : 'route' as const,
          status: 'unavailable' as const,
          reason: 'cancelled',
        })),
      }
      : pending.telemetry.outcome === 'unavailable'
        ? pending.telemetry
        : { ...pending.telemetry, outcome: 'unavailable' as const, rejectionCode: 'step_rejected' }
    queueMicrotask(() => { this.recordLoopTelemetry(session, telemetry) })
  }

  /** Append one loop Decision record through the optional token meter. */
  private recordLoopTelemetry(session: Session, record: DecisionTelemetryRecord): void {
    try {
      this.ctx.get('tokenMeter')?.recordDecisionTelemetry(session, record)
    } catch (error: unknown) {
      /* v8 ignore next 2 -- a closed Session is reported without failing the completed step. */
      this.ctx.logger.warn(
        `decision-routing: loop Decision record was not persisted: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** Materialize a failed or unusable native call as baseline fallback. */
  private failure(
    input: DecisionTaskStartInput,
    decisionId: string,
    startedMono: number,
    startedAt: number,
    checks: readonly string[],
    reason: string,
    blockingMs?: number,
  ): DecisionTaskStartOutcome {
    const suggestions: DecisionSuggestion[] = checks.map(check => ({
      check: check === EFFORT_QUESTION ? 'effort' : 'route',
      kind: 'unavailable',
      reason,
    }))
    const blocking = blockingMs ?? elapsed(startedMono)
    const route = this.config.decision
    /* v8 ignore next -- taskStartEnabled guarantees the route before this helper runs. */
    if (route === undefined) return disabledOutcome(input.baseline)
    return {
      selection: input.baseline,
      status: 'fallback',
      decisionId,
      telemetry: telemetryRecord({
        decisionId,
        input,
        route,
        startedAt,
        blockingMs: blocking,
        usage: undefined,
        outcome: 'unavailable',
        rejectionCode: reason,
      }),
      suggestions,
      blockingMs: blocking,
    }
  }
}

/** Build an outcome that leaves this step on its captured baseline. */
function disabledLoopOutcome(selection: Readonly<ModelSelection>): DecisionAgentLoopOutcome {
  return { selection, status: 'disabled', suggestions: [], blockingMs: 0 }
}

/** Compare provider, model, and explicit effort. */
function sameSelection(left: Readonly<ModelSelection>, right: Readonly<ModelSelection>): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/** Build one durable loop Decision record owned by the step's turn. */
function loopTelemetryRecord(args: {
  readonly decisionId: string
  readonly turn: number
  readonly step: number
  readonly route: NonNullable<ResolvedDecisionConfig['decision']>
  readonly startedAt: number
  readonly blockingMs: number
  readonly usage: { readonly inputTokens: number } | undefined
  readonly outcome: DecisionTelemetryRecord['outcome']
  readonly rejectionCode: string | undefined
  readonly diagnostics: readonly DecisionDiagnostic[]
}): DecisionTelemetryRecord {
  return {
    decisionId: args.decisionId,
    taskRunId: `turn:${String(args.turn)}`,
    stage: 'agent_loop',
    step: args.step,
    provider: args.route.provider,
    model: args.route.model,
    ...args.usage === undefined ? {} : { usage: { inputTokens: args.usage.inputTokens } },
    usageStatus: args.usage === undefined ? 'missing' : 'reported',
    startedAt: args.startedAt,
    endedAt: Date.now(),
    blockingMs: args.blockingMs,
    blocking: true,
    outcome: args.outcome,
    ...args.rejectionCode === undefined ? {} : { rejectionCode: args.rejectionCode },
    diagnostics: args.diagnostics,
  }
}

/** Project decoded suggestions into the closed structured diagnostic shape. */
function suggestionDiagnostics(
  suggestions: readonly DecisionSuggestion[],
): DecisionDiagnostic[] {
  return suggestions.map(suggestion => suggestion.kind === 'suggestion'
    ? {
      check: suggestion.check,
      status: 'suggested',
      optionId: suggestion.value,
    }
    : suggestion.kind === 'abstain'
      ? { check: suggestion.check, status: 'abstained', reason: suggestion.reason }
      : { check: suggestion.check, status: 'unavailable', reason: suggestion.reason })
}

/**
 * Whether any message carries an image occurrence the request would send as
 * image bytes. An offloaded image already travels as placeholder text on every
 * route, so it constrains no target's modalities.
 * @param messages - the request messages this step will send.
 * @returns whether at least one live image occurrence is present.
 */
function messagesNeedImage(messages: readonly { readonly content: readonly ContentBlock[] }[]): boolean {
  return messages.some(message =>
    message.content.some(block => block.type === 'image' && block.offloaded !== true))
}

/** UTF-8 byte length of one string. */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Keep the newest structured tool outcomes within the configured byte budget. */
function boundedRecentResults(
  outcomes: readonly Readonly<Record<string, unknown>>[],
  maxBytes: number,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (maxBytes < 2) return undefined
  const kept: Readonly<Record<string, unknown>>[] = []
  for (const outcome of outcomes.slice(-6).reverse()) {
    const next = [outcome, ...kept]
    if (utf8Length(JSON.stringify(next)) > maxBytes) break
    kept.unshift(outcome)
  }
  return kept
}

/** Build the bounded native state for one Agent Loop step. */
function loopState(
  session: Session,
  messages: readonly UserMessage[],
  baseline: Readonly<ModelSelection>,
  maxStateBytes: number,
  maxToolSummaryBytes: number,
  facts: {
    readonly signals: SessionSignals
    readonly evidence: boolean
    readonly candidates: readonly ResolvedCandidate[]
    readonly delegationOptions: readonly DelegationOption[]
    /** A candidate selection applies to one step and is then restored. */
    readonly oneStep: boolean
    /** Candidate route the previous step ran on, when one-step authorization restored it. */
    readonly previousStep?: { readonly provider: string; readonly model: string } | undefined
  },
): Record<string, unknown> | undefined {
  const signals = facts.signals
  const handoff = facts.delegationOptions[0]
  const recent = signals.batches.flatMap(batch => batch.outcomes).slice(-6).map(outcome => ({
    tool: outcome.tool,
    status: outcome.ok ? 'ok' : 'error',
    ...outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode },
    ...outcome.commandClass === undefined ? {} : { commandClass: outcome.commandClass },
    ...outcome.path === undefined ? {} : { path: outcome.path },
    ...outcome.tests === undefined ? {} : { tests: outcome.tests },
  }))
  const switchScope = facts.oneStep && facts.candidates.length > 0
    ? { switchScope: { appliesTo: 'one_step' as const, restoresTo: baseline.model } }
    : {}
  const recentToolResults = boundedRecentResults(recent, maxToolSummaryBytes)
  const base = {
    stage: 'agent_loop',
    baseline: {
      provider: baseline.provider,
      model: baseline.model,
      ...baseline.reasoningEffort === undefined ? {} : { effort: String(baseline.reasoningEffort) },
    },
    ...recentToolResults === undefined ? {} : { recentToolResults },
    ...facts.previousStep === undefined ? {} : { previousStep: facts.previousStep },
    ...switchScope,
  }
  if (!facts.evidence) {
    return boundedState(base, currentTask(session, messages), maxStateBytes)
  }
  return boundedState({
    ...base,
    progress: {
      lastAssistantClaim: signals.lastAssistant.trim() === ''
        ? 'unknown'
        : signals.lastAssistant,
    },
    ...handoff === undefined ? {} : {
      handoff: {
        repositoryPath: session.header.cwd ?? 'unknown',
        alreadyChangedFiles: signals.changedFiles,
      },
    },
  }, currentTask(session, messages), maxStateBytes)
}

/** Build the native questions for the enabled judgments. */
function buildQuestions(
  efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[],
  candidates: readonly ResolvedCandidate[],
  config: ResolvedDecisionConfig,
  delegationOptions: readonly DelegationOption[],
  askIntent: boolean,
  stage: 'task_start' | 'agent_loop',
): Record<string, NativeQuestion> {
  const questions: Record<string, NativeQuestion> = {}
  if (askIntent) {
    questions[INTENT_QUESTION] = {
      type: 'choice',
      instructions: 'Does progress.lastAssistantClaim state a specific, actionable intent for the next piece of work?',
      criteria: {
        [INTENT_CLEAR]: 'It names the next work with a concrete goal and enough scope, expected result, or acceptance to start.',
        [INTENT_UNCLEAR]: 'It is absent, only a generic continuation such as "continue" or "let me look", '
          + 'or it does not say what work comes next.',
      },
    } satisfies NativeChoiceQuestion
  }
  if (config.effortSelection !== 'off'
    && efforts.length > 0
    && !efforts.some(effort => effort.id === KEEP_CURRENT)) {
    const criteria: Record<string, string> = {}
    for (const effort of efforts) criteria[effort.id] = effort.description ?? effort.name
    criteria[KEEP_CURRENT] = 'Keep the current reasoning effort.'
    questions[EFFORT_QUESTION] = {
      type: 'choice',
      instructions: stage === 'task_start'
        ? 'Which reasoning effort should the current model use to start this task? Keep the current effort if the supplied information is insufficient.'
        : 'Which reasoning effort should the current model use for the next step? Use the task and observed tool results; assistant text is an unverified statement. Keep the current effort if the supplied information is insufficient.',
      criteria,
    } satisfies NativeChoiceQuestion
  }
  if (config.modelSwitch !== 'off' && candidates.length > 0) {
    const oneStep = stage === 'agent_loop' && config.modelSwitchLimits.oneStep
    const criteria: Record<string, string> = {
      [CURRENT_ROUTE]: oneStep ? 'Keep the original model for this step.' : 'Keep the current model.',
    }
    for (const candidate of candidates) {
      const description = `Use ${candidate.provider}/${candidate.model}`
        + (candidate.effort === undefined ? '.' : ` with reasoning effort ${candidate.effort}.`)
        + (candidate.description === undefined ? '' : ` ${candidate.description}`)
      criteria[candidate.id] = oneStep
        ? `${description} Applies to one step; the host restores the original model at the next step unless this decision chooses it again.`
        : description
    }
    questions[ROUTE_QUESTION] = {
      type: 'choice',
      instructions: stage === 'task_start'
        ? 'Which allowed model should start this task? Keep the current model if the supplied information is insufficient.'
        : (oneStep
          ? askIntent
            ? 'Which model should run the next step? Judge the work intent declared in progress.lastAssistantClaim, not the size of the whole task.'
            : 'Which model should run the next step? Judge the task and recentToolResults, not only the size of the whole task.'
          : askIntent
            ? 'Which allowed model should continue this task? Judge the work intent declared in progress.lastAssistantClaim, not the size of the whole task.'
            : 'Which allowed model should continue this task? Judge the task and recentToolResults; do not estimate only the size of the whole task.')
          + ' Assistant text is an unverified statement made before the observed tool results; do not assume the stated work is still pending. Keep the current model if the supplied information is insufficient.',
      criteria,
    } satisfies NativeChoiceQuestion
    if (config.routeFitThreshold !== undefined) {
      questions[ROUTE_FIT_QUESTION] = {
        type: 'noul',
        instructions: 'Is at least one allowed candidate model a good fit for continuing this task?',
      } satisfies NativeNoulQuestion
    }
  }
  // Delegation judges the intent declared in the current state, so it needs
  // the evidence state that carries `progress.lastAssistantClaim`.
  if (delegationOptions.length > 0 && config.evidence) {
    questions[HANDOFF_QUESTION] = handoffQuestion(delegationOptions)
  }
  return questions
}

/**
 * Build the native handoff question for the candidates one step may use.
 * The explicit segment tool reuses the same choices, but states its own
 * evidence rule: that declaration has not been started, so the loop's
 * "the statement preceded the observed tool results" warning does not apply.
 * @param delegationOptions - candidates the host is willing to start.
 * @param source - whether the segment arrives from the loop offer or the tool.
 * @returns the Choice question submitted under `handoff`.
 */
function handoffQuestion(
  delegationOptions: readonly DelegationOption[],
  source: 'loop' | 'request' = 'loop',
): NativeChoiceQuestion {
  const criteria: Record<string, string> = {
    [CONTINUE_PARENT]: 'Keep the parent Agent on that intent; it is unclear, needs parent-only context, '
      + 'or cannot be verified and delivered as one bounded work segment.',
  }
  for (const option of delegationOptions) {
    criteria[option.optionKey] = `Suspend the parent request and let ${option.candidate.provider}/${option.candidate.model} execute exactly the declared intent segment in the shared repository, `
      + 'only when the intent is clear, its inputs are present, its acceptance command is explicit, and the result can be verified before the parent resumes.'
      + (option.candidate.effort === undefined ? '' : ` Reasoning effort: ${option.candidate.effort}.`)
      + (option.candidate.description === undefined ? '' : ` ${option.candidate.description}`)
  }
  const instructions = source === 'request'
    ? 'Can one listed candidate execute the declared segment while the parent waits? '
      + 'The candidate receives that package and repository access, not the parent conversation. '
      + 'The parent declared this segment and called the host before starting it, so it is not complete yet. '
      + 'The host keeps a scoped change even when the segment stops early or the check still fails, and returns it to the parent for review; '
      + 'it rolls back only a change outside the declared paths or a run with an unsettled tool call. '
      + 'Choose continue only when the segment needs the parent conversation, cannot be verified by its acceptance command, or is not a bounded piece of work.'
    : 'Can one listed candidate execute the next-work intent declared in progress.lastAssistantClaim as a bounded segment while the parent request is suspended? '
      + 'The candidate receives that statement and repository access, not the parent conversation. '
      + 'The statement preceded the observed tool results; choose continue if the segment is already complete or its remaining scope is unclear. '
      + 'Judge only that segment, and require a clear scope, complete inputs, and a concrete acceptance command.'
  return { type: 'choice', instructions, criteria }
}

/**
 * Compose the canonical work-intent line for one explicit segment request, in
 * the exact form the host's parser accepts.
 * @param request - the model-supplied segment fields.
 * @returns one line the parser maps back to its intent and acceptance.
 */
function segmentIntentLine(request: DecisionSegmentRequest): string {
  return `Work intent: goal ${oneLine(request.goal)}; scope ${oneLine(request.scope)}; `
    + `facts ${oneLine(request.facts)}; direction ${oneLine(request.direction)}; `
    + `stop ${oneLine(request.stopIf)}; acceptance ${oneLine(request.acceptance)}`
}

/**
 * Collapse one package field to a single line.
 *
 * The intent line is a one-line form, so a newline inside `facts` or `direction`
 * would hide the trailing acceptance field and make an otherwise valid package
 * fail validation.
 * @param value - model-supplied field text.
 * @returns the same text with runs of whitespace collapsed.
 */
function oneLine(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

/**
 * Bounded whitelisted facts for the newest tool outcomes, in the same shape the
 * loop state carries. An explicit segment request includes them so the Decision
 * can judge whether the segment's inputs are already observed.
 * @param signals - the calling Session's tracked facts.
 * @returns at most six outcome records, newest last.
 */
function recentToolFacts(signals: SessionSignals): readonly Readonly<Record<string, unknown>>[] {
  return signals.batches.flatMap(batch => batch.outcomes).slice(-6).map(outcome => ({
    tool: outcome.tool,
    status: outcome.ok ? 'ok' : 'error',
    ...outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode },
    ...outcome.commandClass === undefined ? {} : { commandClass: outcome.commandClass },
    ...outcome.path === undefined ? {} : { path: outcome.path },
    ...outcome.tests === undefined ? {} : { tests: outcome.tests },
  }))
}

/** Build an outcome that performs no native call. */
function disabledOutcome(baseline: Readonly<ModelSelection>): DecisionTaskStartOutcome {
  return { selection: baseline, status: 'disabled', suggestions: [], blockingMs: 0 }
}

/** Monotonic milliseconds elapsed since a start mark. */
function elapsed(startedMono: number): number {
  return Math.max(0, Math.round(performance.now() - startedMono))
}

/** One Decision call's deadline: a referenced timer plus its cleanup. */
interface DecisionDeadline {
  /** Aborts once the configured budget is spent. */
  readonly signal: AbortSignal
  /** Release the timer so a finished Decision no longer holds the event loop. */
  dispose(): void
}

/**
 * Start the single deadline shared by capability lookups, the native request,
 * and its response body. The timer is deliberately referenced: unlike
 * `AbortSignal.timeout()`, it keeps Node running, so an adapter that ignores
 * the signal and returns a promise holding no handle cannot let a headless
 * process exit before the deadline falls back to the baseline.
 */
function startDeadline(timeoutMs: number): DecisionDeadline {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Decision deadline of ${String(timeoutMs)}ms expired`, 'TimeoutError'))
  }, timeoutMs)
  return {
    signal: controller.signal,
    dispose: () => { clearTimeout(timer) },
  }
}

/** Rethrow external cancellation; a timeout has already produced a failure result. */
function throwIfExternalAbort(external: AbortSignal): void {
  if (external.aborted) throw external.reason
}

/** Map native answers into per-check suggestions. */
function mapAnswers(
  result: Extract<NativeDecisionResult, { kind: 'success' }>,
  baseline: Readonly<ModelSelection>,
  candidates: readonly ResolvedCandidate[],
  config: ResolvedDecisionConfig,
  questions: Readonly<Record<string, NativeQuestion>>,
  delegationOptions: readonly DelegationOption[],
): MappedAnswers {
  const suggestions: DecisionSuggestion[] = []
  const intent = intentClarity(result, questions)
  const effortQuestion = questions[EFFORT_QUESTION]
  if (effortQuestion !== undefined) {
    const value = result.answers[EFFORT_QUESTION]
    const read = value === undefined
      ? { ok: false as const, reason: 'missing_field' as const }
      : readChoiceAnswer(value)
    if (!read.ok) {
      suggestions.push({ check: 'effort', kind: 'unavailable', reason: read.reason })
    } else if (read.answer.choice === KEEP_CURRENT) {
      suggestions.push({ check: 'effort', kind: 'abstain', reason: 'explicit_keep_current' })
    } else if (effortQuestion.type === 'choice' && Object.hasOwn(effortQuestion.criteria, read.answer.choice)) {
      suggestions.push({
        check: 'effort',
        kind: 'suggestion',
        value: read.answer.choice,
        provider: baseline.provider,
        model: baseline.model,
        effort: read.answer.choice,
      })
    } else {
      suggestions.push({ check: 'effort', kind: 'unavailable', reason: 'unknown_option' })
    }
  }

  let route: DecisionSuggestion | undefined
  const routeQuestion = questions[ROUTE_QUESTION]
  if (routeQuestion !== undefined) {
    const value = result.answers[ROUTE_QUESTION]
    const read = value === undefined
      ? { ok: false as const, reason: 'missing_field' as const }
      : readChoiceAnswer(value)
    if (!read.ok) {
      route = { check: 'route', kind: 'unavailable', reason: read.reason }
    } else if (read.answer.choice === CURRENT_ROUTE) {
      route = { check: 'route', kind: 'abstain', reason: 'explicit_keep_current' }
    } else {
      const candidate = candidates.find(entry => entry.id === read.answer.choice)
      route = candidate === undefined
        ? { check: 'route', kind: 'unavailable', reason: 'unknown_candidate' }
        : {
          check: 'route',
          kind: 'suggestion',
          value: candidate.id,
          provider: candidate.provider,
          model: candidate.model,
          ...candidate.effort === undefined ? {} : { effort: candidate.effort },
        }
    }
  }

  if (route !== undefined && questions[ROUTE_FIT_QUESTION] !== undefined) {
    const value = result.answers[ROUTE_FIT_QUESTION]
    const read = value === undefined
      ? { ok: false as const, reason: 'missing_field' as const }
      : readNoulAnswer(value)
    if (!read.ok) {
      route = { check: 'route', kind: 'unavailable', reason: read.reason }
    } else if (config.routeFitThreshold !== undefined && read.answer.noul < config.routeFitThreshold) {
      route = { check: 'route', kind: 'abstain', reason: 'route_fit_below_threshold' }
    }
  }
  if (route !== undefined) suggestions.push(route)

  const handoffQuestion = questions[HANDOFF_QUESTION]
  if (handoffQuestion !== undefined) {
    const value = result.answers[HANDOFF_QUESTION]
    const read = value === undefined
      ? { ok: false as const, reason: 'missing_field' as const }
      : readChoiceAnswer(value)
    if (!read.ok) {
      suggestions.push({ check: 'handoff', kind: 'unavailable', reason: read.reason })
    } else if (read.answer.choice === CONTINUE_PARENT) {
      suggestions.push({ check: 'handoff', kind: 'abstain', reason: 'explicit_keep_current' })
    } else {
      const option = delegationOptions.find(entry => entry.optionKey === read.answer.choice)
      suggestions.push(option === undefined
        ? { check: 'handoff', kind: 'unavailable', reason: 'unknown_candidate' }
        : {
          check: 'handoff',
          kind: 'suggestion',
          value: option.optionKey,
          provider: option.candidate.provider,
          model: option.candidate.model,
          ...option.candidate.effort === undefined ? {} : { effort: option.candidate.effort },
        })
    }
  }
  return { suggestions, ...intent === undefined ? {} : { intent } }
}

/**
 * Read the intent-clarity answer. A missing, malformed, or unsubmitted choice
 * is unavailable and never becomes an actionable suggestion.
 * @param result - completed native response.
 * @param questions - questions this call submitted.
 * @returns the clarity, or undefined when the intent question was not asked.
 */
function intentClarity(
  result: Extract<NativeDecisionResult, { kind: 'success' }>,
  questions: Readonly<Record<string, NativeQuestion>>,
): DecisionIntentClarity | undefined {
  if (questions[INTENT_QUESTION] === undefined) return undefined
  const value = result.answers[INTENT_QUESTION]
  if (value === undefined) return 'unavailable'
  const read = readChoiceAnswer(value)
  if (!read.ok) return 'unavailable'
  if (read.answer.choice === INTENT_CLEAR) return 'clear'
  if (read.answer.choice === INTENT_UNCLEAR) return 'unclear'
  return 'unavailable'
}

/**
 * Map one native result to the bounded facts the audit records beside the raw
 * answers. Only the intent judgment needs this: every other answer is already
 * an option id or a rejection code in the durable diagnostics.
 * @param result - completed native response.
 * @param questions - questions this call submitted.
 * @returns audit facts, or undefined when no question needed mapping.
 */
function intentAudit(
  result: NativeDecisionResult,
  questions: Readonly<Record<string, NativeQuestion>>,
): NativeAuditMapping | undefined {
  if (questions[INTENT_QUESTION] === undefined) return undefined
  const intent = result.kind === 'success'
    ? intentClarity(result, questions)
    : undefined
  return { intent: intent ?? 'unavailable' }
}

/** Apply mode policy and produce the final outcome and telemetry. */
function finish(
  config: ResolvedDecisionConfig,
  input: DecisionTaskStartInput,
  decisionId: string,
  startedAt: number,
  blockingMs: number,
  result: Extract<NativeDecisionResult, { kind: 'success' }>,
  suggestions: readonly DecisionSuggestion[],
): DecisionTaskStartOutcome {
  const routeSuggestion = suggestions.find(
    (suggestion): suggestion is Extract<DecisionSuggestion, { kind: 'suggestion' }> =>
      suggestion.check === 'route' && suggestion.kind === 'suggestion',
  )
  const effortSuggestion = suggestions.find(
    (suggestion): suggestion is Extract<DecisionSuggestion, { kind: 'suggestion' }> =>
      suggestion.check === 'effort' && suggestion.kind === 'suggestion',
  )
  const applyMode = config.mode === 'apply'
  let selection: Readonly<ModelSelection> = input.baseline
  let applied = false
  if (applyMode && config.modelSwitch === 'apply' && routeSuggestion !== undefined) {
    selection = {
      provider: routeSuggestion.provider,
      model: routeSuggestion.model,
      ...routeSuggestion.effort === undefined
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(routeSuggestion.effort) },
    }
    applied = true
  }
  // A switch makes the effort answer belong to the previous route, so it is never carried over.
  if (applyMode && !applied && config.effortSelection === 'apply' && effortSuggestion !== undefined) {
    selection = {
      provider: input.baseline.provider,
      model: input.baseline.model,
      reasoningEffort: brandString<ReasoningEffortId>(effortSuggestion.value),
    }
    applied = true
  }

  const anySuggestion = suggestions.some(suggestion => suggestion.kind === 'suggestion')
  const anyAbstain = suggestions.some(suggestion => suggestion.kind === 'abstain')
  const anyUnavailable = suggestions.some(suggestion => suggestion.kind === 'unavailable')
  const outcome: DecisionTelemetryRecord['outcome'] = applied
    ? 'applied'
    : anySuggestion
      ? 'shadow'
      : anyAbstain && !anyUnavailable
        ? 'abstained'
        : 'unavailable'
  const rejectionCode = suggestions.find(suggestion => suggestion.kind === 'unavailable')?.reason
  const route = config.decision
  /* v8 ignore next -- taskStartEnabled guarantees the route before this helper runs. */
  if (route === undefined) return disabledOutcome(input.baseline)
  return {
    selection,
    status: applied ? 'applied' : config.mode === 'shadow' ? 'shadow' : 'fallback',
    decisionId,
    telemetry: telemetryRecord({
      decisionId,
      input,
      route,
      startedAt,
      blockingMs,
      usage: result.usage,
      outcome,
      rejectionCode,
    }),
    suggestions,
    blockingMs,
  }
}

/** Build one durable Decision telemetry record without inventing usage buckets. */
function telemetryRecord(args: {
  readonly decisionId: string
  readonly input: DecisionTaskStartInput
  readonly route: NonNullable<ResolvedDecisionConfig['decision']>
  readonly startedAt: number
  readonly blockingMs: number
  readonly usage: { readonly inputTokens: number } | undefined
  readonly outcome: DecisionTelemetryRecord['outcome']
  readonly rejectionCode: string | undefined
}): DecisionTelemetryRecord {
  return {
    decisionId: args.decisionId,
    taskRunId: args.input.taskRunId,
    stage: 'task_start',
    provider: args.route.provider,
    model: args.route.model,
    ...args.usage === undefined ? {} : { usage: { inputTokens: args.usage.inputTokens } },
    usageStatus: args.usage === undefined ? 'missing' : 'reported',
    startedAt: args.startedAt,
    endedAt: Date.now(),
    blockingMs: args.blockingMs,
    blocking: true,
    outcome: args.outcome,
    ...args.rejectionCode === undefined ? {} : { rejectionCode: args.rejectionCode },
  }
}
