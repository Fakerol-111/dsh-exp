/**
 * Public contracts of the experimental Decision routing plugin.
 *
 * The native Alibaba System One response is decoded into these internal
 * suggestions; callers never receive native answer objects or invented
 * per-check JSON.
 *
 * @module @deepseek-ai/dsh-decision-routing/types
 */

import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { DecisionTelemetryRecord } from '@deepseek-ai/dsh-token-meter'

/** Global switch for whether Decision results change the request. */
export type DecisionMode = 'off' | 'shadow' | 'apply'

/** One allowed execution model. `effort` is the configured target effort, never inherited from another route. */
export interface DecisionCandidateConfig {
  /** Opaque option key submitted in the native route question; must be unique and must not be `current`. */
  readonly id: string
  /** Registered provider route of the candidate. */
  readonly provider: string
  /** Exact model id of the candidate. */
  readonly model: string
  /** Effort used when this candidate is selected; must be declared by the target model when present. */
  readonly effort?: string
  /** Optional model-facing description submitted as the route criterion. */
  readonly description?: string
}

/** The two independent action judgments this plugin can submit. */
export type DecisionCheck = 'effort' | 'route'

/**
 * Whether the latest assistant text in the Decision state declares a specific,
 * actionable next-work intent. `unavailable` means the native answer was
 * missing, malformed, or outside the submitted choices.
 */
export type DecisionIntentClarity = 'clear' | 'unclear' | 'unavailable'

/** One native answer decoded into an effective internal outcome. */
export type DecisionSuggestion =
  | {
    readonly check: 'effort' | 'route' | 'handoff'
    readonly kind: 'suggestion'
    readonly value: string
    readonly provider: string
    readonly model: string
    /** Reasoning effort the suggestion would set; absent means the route's adapter default. */
    readonly effort?: string
  }
  | {
    readonly check: 'effort' | 'route' | 'handoff'
    readonly kind: 'abstain'
    readonly reason: 'explicit_keep_current' | 'route_fit_below_threshold'
  }
  | {
    readonly check: 'effort' | 'route' | 'handoff'
    readonly kind: 'unavailable'
    readonly reason: string
  }

/**
 * Failed-attempt recovery for one logical work segment.
 *
 * A logical task keeps its goal, workspace, verification command, and total
 * budget while individual execution attempts are replaceable: when the first
 * child session ends without a verified result, the host settles it, captures
 * the site it left on disk, and may start one new child session from a compact
 * recovery pack instead of rolling the whole segment back.
 */
export interface DecisionRecoveryConfig {
  /** Whether a failed attempt may be followed by one new child session; defaults to false. */
  readonly enabled?: boolean
  /** Execution attempts one logical task may run, including the first; defaults to 2. */
  readonly maxAttempts?: number
  /** Tokens the whole chain may spend, summed from child-reported usage; absent leaves it uncapped. */
  readonly totalTokenBudget?: number
  /** Wall-clock ceiling for the whole chain, first attempt included; defaults to attempts × timeoutMs. */
  readonly totalTimeoutMs?: number
  /** Directory receiving site patches and recovery packs; defaults to the delegation audit file's directory. */
  readonly artifactDir?: string
}

/** One candidate model eligible to execute a declared work-intent segment. */
export interface DecisionDelegationConfig {
  /** Whether delegation suggestions are reported or executed. */
  readonly mode: DecisionMode
  /** Registered subagent provider name. */
  readonly provider: string
  /** Delegations allowed per task run; defaults to unlimited. */
  readonly maxPerTask?: number
  /** Completed tool batches required before the option is offered; defaults to 1. */
  readonly offerAfterToolBatches?: number
  /** Child deadline in milliseconds; defaults to 600000. */
  readonly timeoutMs?: number
  /** Host-side acceptance deadline in milliseconds; defaults to 120000. */
  readonly acceptanceTimeoutMs?: number
  /** Stop the child after this many schema-rejected tool calls; omission leaves this limit disabled. */
  readonly maxToolArgumentErrors?: number
  /** Candidate models eligible for the declared work-intent segment. */
  readonly candidates: readonly DecisionCandidateConfig[]
  /** Optional JSONL audit file receiving one line per action. */
  readonly auditPath?: string
  /** Failed-attempt recovery policy; absent keeps the single-attempt behavior. */
  readonly recovery?: DecisionRecoveryConfig
  /** Host-derived candidate segments; absent leaves the parent as the only nominator. */
  readonly candidateGeneration?: DecisionCandidateGenerationConfig
}

/**
 * Policy for deriving candidate work segments from the parent's own tool
 * activity. These values decide when a candidate may be proposed; they never
 * choose an executor or score suitability.
 */
export interface DecisionCandidateGenerationConfig {
  /** Whether the host derives and proposes candidates; defaults to false. */
  readonly enabled?: boolean
  /** Completed steps of evidence a candidate may cite; defaults to 6. */
  readonly windowSteps?: number
  /** Distinct located files required before a candidate is ripe; defaults to 2. */
  readonly minFiles?: number
  /** Candidates one task run may propose; defaults to 3. */
  readonly maxProposals?: number
  /** Require an observed failing check as the acceptance entry; defaults to true. */
  readonly requireFailingCheck?: boolean
  /** Optional JSONL audit file receiving one line per candidate lifecycle event. */
  readonly auditPath?: string
}

/** Which source supplied one field of a confirmed candidate segment. */
export type CandidateFieldSource = 'algorithm' | 'parent' | 'host_default'

/** What the host tells the Decision about the candidate the parent confirmed. */
export interface DecisionSegmentCandidateState {
  /** Candidate id the parent confirmed. */
  readonly id: string
  /** Always host-derived: the candidate came from observed tool activity. */
  readonly source: 'host_evidence'
  /** Whether the target was still unedited when the parent confirmed. */
  readonly proposedBeforeImplementation: boolean
  /** Which fields the algorithm proposed, the parent corrected, or the host defaulted. */
  readonly fieldSources: Readonly<Record<string, CandidateFieldSource>>
}

/** What the host does with a captured site after an attempt ends unverified. */
export type DecisionRecoveryAction =
  /** One new child session continues from the captured site. */
  | 'recovered'
  /** The parent takes the work back and the chain's changes are rolled back. */
  | 'returned'

/** What one loop Decision did with the currently declared work segment. */
export interface DecisionDelegationOutcome {
  readonly status: 'shadow' | 'completed' | 'blocked'
  readonly candidateId: string
  readonly provider: string
  readonly model: string
  /**
   * Monotonic milliseconds the host held the parent while executing and
   * validating this segment.
   */
  readonly waitMs?: number
  /** Why the host could not execute the declared segment. */
  readonly reason?: string
}

/** Request facts captured before the first task request is sent. */
export interface DecisionTaskStartInput {
  /** Task-run id the Decision telemetry belongs to; the first fresh session turn uses `turn:1`. */
  readonly taskRunId: string
  /** Host request or session identity used only for diagnostics. */
  readonly requestId: string
  /** Accepted task text, bounded again by `maxStateBytes` before it is sent. */
  readonly task: string
  /** Selection the task would use without this decision. */
  readonly baseline: Readonly<ModelSelection>
  /** Host wall-clock acceptance time, captured before this call. */
  readonly acceptedAt: number
  /** External cancellation; aborting ends the task-start flow instead of falling back. */
  readonly signal: AbortSignal
}

/** Effective result of one task-start routing resolution. */
export interface DecisionTaskStartOutcome {
  /** Complete selection the host must use; always the baseline unless a suggestion was applied. */
  readonly selection: Readonly<ModelSelection>
  /** Whether routing was disabled, changed the selection, only observed it, or fell back. */
  readonly status: 'disabled' | 'applied' | 'shadow' | 'fallback'
  /** Present when a native Decision call was made. */
  readonly decisionId?: string
  /** Durable diagnostic record to append once the owning Session exists. */
  readonly telemetry?: DecisionTelemetryRecord
  /** Decoded per-check results, including suggestions that shadow mode did not apply. */
  readonly suggestions: readonly DecisionSuggestion[]
  /** Monotonic milliseconds spent resolving candidates and the native call. */
  readonly blockingMs: number
}

/** One-step task-start outcome retained for the later Agent Loop integration. */
export interface TaskStartBinding {
  readonly agent: Agent
  readonly outcome: DecisionTaskStartOutcome
}

/** The live Agent surface one Agent Loop decision reads. */
export type DecisionLoopAgent = Agent

/** Request facts captured before one Agent Loop step fixes its selection. */
export interface DecisionAgentLoopInput {
  /** Agent whose current Session and selection the decision observes. */
  readonly agent: DecisionLoopAgent
  /** Messages claimed for this step, before pre-step rewriting. */
  readonly messages: readonly UserMessage[]
  /** Turn that will own the step. */
  readonly turn: number
  /** Proposed step, dense within the turn. */
  readonly step: number
  /** Complete selection captured when the loop entered step preparation. */
  readonly selection: Readonly<ModelSelection>
  /** External cancellation; aborting ends the wait without applying a suggestion. */
  readonly signal: AbortSignal
}

/**
 * Facts one Agent Loop step reports when its adopted selection's admission
 * preparation begins.
 */
export interface DecisionStepAdmissionInput {
  /** Agent whose step adopted the selection. */
  readonly agent: DecisionLoopAgent
  /** Turn that will own the step. */
  readonly turn: number
  /** Proposed step, dense within the turn. */
  readonly step: number
  /** The turn's cancellation signal. */
  readonly signal: AbortSignal
  /** Selection the step adopted for the changed route. */
  readonly modelSelection: Readonly<ModelSelection>
  /** Baseline selection captured before `agent/resolve-step-model`. */
  readonly baseline: Readonly<ModelSelection>
}

/**
 * Facts one Agent Loop step reports when its adopted selection cannot prepare
 * the request it would dispatch.
 */
export interface DecisionStepFallbackInput {
  /** Agent whose step adopted the failed selection. */
  readonly agent: DecisionLoopAgent
  /** Messages claimed for this step. */
  readonly messages: readonly UserMessage[]
  /** Turn that will own the step. */
  readonly turn: number
  /** Proposed step, dense within the turn. */
  readonly step: number
  /** The turn's cancellation signal. */
  readonly signal: AbortSignal
  /** Selection whose request preparation failed. */
  readonly modelSelection: Readonly<ModelSelection>
  /** Baseline selection captured before `agent/resolve-step-model`. */
  readonly baseline: Readonly<ModelSelection>
  /** Why the adopted selection cannot prepare its request. */
  readonly reason: 'prepare_failed' | 'prepare_timeout'
}

/** Effective result of one Agent Loop routing resolution. */
export interface DecisionAgentLoopOutcome {
  /** Complete selection this step must use; always the baseline unless an effort was applied. */
  readonly selection: Readonly<ModelSelection>
  /** Whether routing was unavailable for this step, applied an effort, only observed it, or fell back. */
  readonly status: 'disabled' | 'applied' | 'shadow' | 'fallback'
  /** Present when a native Decision call was made. */
  readonly decisionId?: string
  /** Durable diagnostic record committed once the step is admitted. */
  readonly telemetry?: DecisionTelemetryRecord
  /** Decoded per-check results, including route suggestions kept as diagnostics only. */
  readonly suggestions: readonly DecisionSuggestion[]
  /**
   * Clarity of the next-work intent the Decision read from
   * `progress.lastAssistantClaim`, when that question was submitted. This is an
   * observation for routing and audit; it never authorizes or blocks a tool.
   */
  readonly intent?: DecisionIntentClarity
  /** Effective delegation action for this step, when the declared segment was offered. */
  readonly delegation?: DecisionDelegationOutcome
  /**
   * Monotonic milliseconds spent resolving capabilities and the native call.
   * A changed route also prepares its actual request after this outcome is
   * returned; its blocking continues to that admission and the durable record
   * carries the longer wait. Delegated execution and validation time are
   * excluded here and reported by `delegation.waitMs`.
   */
  readonly blockingMs: number
}

/** One work segment the parent explicitly asks the host to route. */
export interface DecisionSegmentRequest {
  /** Specific problem the segment solves. */
  readonly goal: string
  /** Code areas the segment may inspect or change. */
  readonly scope: string
  /** Concrete code facts and dependencies already confirmed before the call. */
  readonly knownFacts: string
  /** Why the parent conversation and coupled changes are not required. */
  readonly independence: string
  /** What the segment must produce: a patch, analysis, or verification. */
  readonly expectedResult: string
  /** One command line the host runs verbatim from the repository root. */
  readonly acceptance: string
}

/**
 * Effective result of one explicit segment request.
 *
 * Unlike the Agent Loop offer, this path needs no announced-tool-batch evidence:
 * the parent calls a tool, the host asks the Decision who executes the declared
 * segment, and the outcome returns in the tool result so the parent resumes in
 * the same step.
 */
export interface DecisionSegmentOutcome {
  /** Whether a candidate executed the segment, the parent kept it, or nothing ran. */
  readonly status: 'delegated' | 'kept' | 'blocked'
  /** Model-facing text returned as the tool result. */
  readonly message: string
  /** Machine-readable reason for `kept` and `blocked`. */
  readonly reason?: string
  /** Native Decision id the host recorded, when a call was made. */
  readonly decisionId?: string
  /** Candidate the Decision selected, when it delegated. */
  readonly candidateId?: string
  /** Paths the delegated execution changed; empty on a kept or blocked segment. */
  readonly files?: readonly string[]
  /** Wall time the delegated execution and its acceptance took, in milliseconds. */
  readonly waitMs?: number
  /** Host-derived candidate the parent answered, when the call named one. */
  readonly candidate?: {
    readonly id: string
    readonly status: 'delegated' | 'kept' | 'rejected' | 'expired' | 'blocked'
    /** Whether the target was still unedited when the parent confirmed it. */
    readonly proposedBeforeImplementation?: boolean
  }
}

/** What the parent says about one host-derived candidate, if anything. */
export interface DecisionSegmentCandidateAnswer {
  /** Candidate id the host proposed. */
  readonly id: string
  /** The parent reports the candidate as stale, wrong, or already done. */
  readonly stale?: boolean
  /** One-line correction recorded when the parent rejects the candidate. */
  readonly correction?: string
}
