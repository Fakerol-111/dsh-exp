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

/**
 * How one cheap execution is settled.
 *
 * `legacy` reserves a final-report request, hides the tools, classifies the
 * result, and restores the segment start on an unsafe outcome. `shared_workspace`
 * keeps whatever the executor left, runs no acceptance gate, reserves no report
 * request, and hands the workspace back as recorded facts.
 */
export type DecisionContinuationMode = 'legacy' | 'shared_workspace'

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

/** One candidate model eligible to execute a declared work-intent segment. */
export interface DecisionDelegationConfig {
  /** Whether delegation suggestions are reported or executed. */
  readonly mode: DecisionMode
  /**
   * How an executed segment is settled and what the parent receives; defaults
   * to `legacy`. `shared_workspace` keeps the workspace the executor left and
   * performs no quality gate.
   */
  readonly continuation?: DecisionContinuationMode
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
  /** Completed executor responses allowed per segment; defaults to 24. */
  readonly maxRequests?: number
  /** Reported executor tokens allowed per segment; defaults to 600000. */
  readonly maxTokens?: number
  /** Reported executor requests allowed across every segment of one task run; defaults to 60. */
  readonly maxRequestsPerTask?: number
  /** Reported executor tokens allowed across every segment of one task run; defaults to 1200000. */
  readonly maxTokensPerTask?: number
  /** Reserved final-report request, tokens, and wall clock inside those limits. */
  readonly wrapUp?: DecisionWrapUpConfig
  /** Bounded execution-context handoff built from the parent Session and earlier cheap answers. */
  readonly handoff?: DecisionHandoffConfig
  /** Automatic host executor tools; defaults to read, grep, glob, edit, write, pwsh. */
  readonly childTools?: {
    /** Tool names allowed for the automatic child executor. */
    readonly allow?: readonly string[]
  }
  /** Directory receiving each segment's patch, hashes, settlement record, and child events. */
  readonly artifactDir?: string
  /** Candidate models eligible for the declared work-intent segment. */
  readonly candidates: readonly DecisionCandidateConfig[]
  /** Optional JSONL audit file receiving one line per action. */
  readonly auditPath?: string
}

/**
 * Execution label the Decision may choose. `strong` keeps the work with the
 * running parent Agent; `cheap` suspends the parent and starts the configured
 * cheap executor. The label, not a provider or model, is the Decision's only
 * view of the executor.
 */
export type ExecutionLabel = 'strong' | 'cheap'

/** Model-facing description of each execution label, submitted as Choice criteria. */
export interface ExecutionLabels {
  /** Description of keeping the work with the parent Agent. */
  readonly strong: string
  /** Description of handing the work to the configured cheap executor. */
  readonly cheap: string
}

/**
 * Host-triggered execution-label routing.
 *
 * The host asks once per routing boundary and owns the cheap segment. With the
 * `pre_generation` trigger the boundary is the parent's next model request:
 * nothing the parent would generate for that step exists yet. With the legacy
 * `tool_batch` trigger the boundary is the first dispatch of an already
 * generated tool batch. Exactly one trigger is mounted; the host asks once per
 * piece of work. `apply` starts the cheap executor on `cheap`; `shadow` records
 * the answer and leaves the work with the parent.
 */
export interface DecisionExecutionConfig {
  /** Whether the host asks the Decision and applies the chosen label. */
  readonly mode?: DecisionMode
  /**
   * Boundary that submits the judgment. `pre_generation` asks before the next
   * parent request; `tool_batch` asks before an already generated tool batch
   * dispatches. The two are mutually exclusive, and `pre_generation` is the
   * default because it can replace work the parent has not generated yet.
   */
  readonly trigger?: 'pre_generation' | 'tool_batch'
  /** Parent-authored handover; enabled by default, with a 30s deadline, 200 code points, and 8 entries. */
  readonly package?: {
    /** Request the short handover from the parent model. */
    readonly enabled?: boolean
    /** Deadline in milliseconds for the parent handover request. */
    readonly timeoutMs?: number
    /** Most code points retained in the handover goal. */
    readonly goalChars?: number
    /** Most repository-relative entry paths retained in the handover. */
    readonly maxFiles?: number
    /** Opt-in selection of evidence for the automatic executor. */
    readonly contextSelection?: {
      /** Submit a separate Noul batch before launching a packaged executor. */
      readonly enabled?: boolean
      /** Most current-turn tool results considered per package. */
      readonly maxCandidates?: number
      /** Minimum Noul probability required to include one result. */
      readonly minProbability?: number
    }
    /** Configurable construction and replay of child evidence. */
    readonly contextPipeline?: ContextPipelineConfig
  }
  /**
   * Executor-label decisions one task run may spend. Required whenever the
   * mode is not `off`.
   */
  readonly maxDecisionsPerTask?: number
  /** Completed steps that must pass after a decision before another; defaults to 0. */
  readonly cooldownSteps?: number
  /** Model-facing label descriptions; omitted fields use the documented defaults. */
  readonly labels?: {
    /** Description submitted as the `strong` criterion. */
    readonly strong?: string
    /** Description submitted as the `cheap` criterion. */
    readonly cheap?: string
  }
  /** Optional JSONL audit file receiving trigger, mapping, and settlement records. */
  readonly auditPath?: string
}

/** Opt-in construction and experiments at the automatic dispatch point. */
export interface ContextPipelineConfig {
  /** Enable configurable construction before a packaged child starts. */
  readonly enabled?: boolean
  /** Retain this many bytes of complete source records before chunking. Defaults to 1 MiB. */
  readonly maxTrajectoryBytes?: number
  /** Choose how a source record becomes independently selectable units. */
  readonly chunker?: {
    /** Chunking strategy. Defaults to tool_call. */
    readonly strategy?: 'message' | 'tool_call' | 'code_block' | 'fixed_tokens'
    /** Include visible parent text. Defaults to true for message and false otherwise. */
    readonly includeAssistant?: boolean
    /** Require at most this many local tokenizer tokens per fixed_tokens unit. */
    readonly tokensPerUnit?: number
  }
  /** Optional local tokenizer for the builder and required for fixed_tokens. */
  readonly tokenizer?: {
    /** Path to tokenizer.json. */
    readonly path?: string
    /** Path to tokenizer_config.json. */
    readonly configPath?: string
  }
  /** Choose how admitted candidates are ranked for the builder. */
  readonly selector?: {
    /** Rank by Jev, use the newest candidates, or use only the fixed task package. Defaults to jev. */
    readonly strategy?: 'jev' | 'recent' | 'none'
    /** Admit at most this many units to the ranking. Defaults to 8. */
    readonly maxCandidates?: number
    /** Replace {unitId} with one candidate ID in every Jev question. */
    readonly question?: string
    /** Minimum yes probability for a ranked Jev unit. Defaults to 0.7. */
    readonly minProbability?: number
  }
  /** Admit ranked evidence under a rendered-text budget. */
  readonly builder?: {
    /** Required allowance for the rendered evidence section, including labels and separators. */
    readonly maxEvidenceTokens?: number
    /** Most evidence units sent to the child. Defaults to 12. */
    readonly maxUnits?: number
  }
  /** Save one bounded workspace and construction record per dispatch when configured. */
  readonly experiment?: {
    /** Private artifact directory outside the execution workspace. */
    readonly directory?: string
    /** Dispatch snapshot to replay with a matching workspace and executor. */
    readonly replayFrom?: string
    /** Limit regular file bytes copied in a dispatch snapshot. Defaults to 64 MiB. */
    readonly maxWorkspaceBytes?: number
    /** Limit filesystem entries in a dispatch snapshot. Defaults to 10000. */
    readonly maxWorkspaceEntries?: number
  }
  /** Most parent-authored instructions accepted in a task package. Defaults to 4. */
  readonly instructionsCount?: number
  /** Most code points in each parent-authored instruction. Defaults to 180. */
  readonly instructionChars?: number
  /** Most code points in the parent-authored deliverable. Defaults to 240. */
  readonly deliverableChars?: number
}

/** Effective result of one host-triggered execution-label decision. */
export type DecisionExecutionOutcome =
  | {
    /** Which executor the host will use, or why it kept the parent without a valid `strong` answer. */
    readonly status: 'strong' | 'shadow' | 'blocked' | 'fallback'
    /** Machine-readable reason for `blocked` and `fallback`; never a native answer. */
    readonly reason?: string
    /** Native Decision id the host recorded, when a call was made. */
    readonly decisionId?: string
    /** Label the host mapped from a valid native answer. */
    readonly label?: ExecutionLabel
  }
  | {
    /** The configured cheap executor ran the pending batch; the parent did not. */
    readonly status: 'cheap'
    /** Native Decision id that selected the label. */
    readonly decisionId: string
    /** The label a valid native answer selected. */
    readonly label: 'cheap'
    /** Model-facing handoff text the caller returns as the result of every call in the batch. */
    readonly message: string
    /** Observable settlement of the cheap execution. */
    readonly settlement: DecisionSegmentSettlement
    /** Wall time the cheap execution and its settlement took, in milliseconds. */
    readonly waitMs?: number
  }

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

/**
 * Reserved end of one cheap segment.
 *
 * The reserve is part of the segment's own limits, not an extension of them:
 * `maxRequests` includes the wrap-up request, so a segment has at most
 * `maxRequests - reserveRequests` work requests. Tokens and wall clock reserve
 * the same way, and the executor is told the real numbers it has left.
 */
export interface DecisionWrapUpConfig {
  /** Model requests reserved for the final report; defaults to 1. */
  readonly reserveRequests?: number
  /** Tokens reserved for the final report; defaults to 60000. */
  readonly reserveTokens?: number
  /** Milliseconds reserved for the final report; defaults to 60000. */
  readonly reserveMs?: number
}

/** Bounded execution-context handoff handed to one cheap segment. */
export interface DecisionHandoffConfig {
  /** Complete character budget for the handoff text; defaults to 16000. */
  readonly maxChars?: number
  /** Character budget for one tool result body; defaults to 1500. */
  readonly perToolChars?: number
  /** Most parent tool results the handoff carries; defaults to 12. */
  readonly maxTools?: number
  /** Character budget for one earlier cheap answer; defaults to 2000. */
  readonly perAnswerChars?: number
  /** Most parent conversation entries the handoff carries; defaults to 8. */
  readonly maxConversation?: number
  /** Character budget for one parent conversation entry; defaults to 4000. */
  readonly perConversationChars?: number
}

/** One work segment the parent explicitly asks the host to route. */
export interface DecisionSegmentRequest {
  /** Specific problem the segment solves. */
  readonly goal: string
  /** Repository-relative paths the segment may inspect or change. */
  readonly scope: string
  /** Located entry points, code facts, source references, and unknown dependencies. */
  readonly facts: string
  /** Implementation direction and invariants the segment must preserve. */
  readonly direction: string
  /** One command line the host runs verbatim from the repository root, and what it covers. */
  readonly acceptance: string
  /** Condition under which the executor must stop and hand the segment back. */
  readonly stopIf: string
}

/**
 * How one delegated segment's actual delivery settled.
 *
 * The kind states what the host observed on disk and in the child Session. It
 * never states whether the work was useful: a read-only segment can complete
 * its whole assignment with no file change, and a changed file can be useless.
 */
export type DecisionSegmentSettlementKind =
  | 'verified'
  | 'partial_unverified'
  | 'read_only_completed'
  | 'no_change'
  | 'unsafe_or_unknown'
  | 'continued_workspace'

/** Why the executor stopped, as one of the four objective outcome classes. */
export type DecisionSegmentStopClass = 'completed' | 'budget' | 'timeout' | 'cancelled' | 'error'

/** The executor's stop, stated separately from file changes and delivered work. */
export interface DecisionSegmentStop {
  /** Objective class of the stop. */
  readonly class: DecisionSegmentStopClass
  /** Exact host or runtime reason, e.g. `completed`, `request_budget`, `executor_error`. */
  readonly reason: string
}

/** One tool call the executor settled, as host-observed evidence. */
export interface DecisionSegmentToolFact {
  /** Registered tool name. */
  readonly name: string
  /** Whether the call's result carried an error. */
  readonly status: 'completed' | 'failed'
  /** Repository-relative path or bounded command the call targeted, when it named one. */
  readonly target?: string
}

/** What the executor actually delivered, independent of the files it changed. */
export interface DecisionSegmentDelivery {
  /** The executor's final answer, or its last assistant text when the host stopped it early; bounded. */
  readonly answer: string
  /** Whether `answer` omits part of the source text. */
  readonly answerTruncated: boolean
  /**
   * Which source `answer` came from: the activation result, the reserved wrap-up
   * request, the last assistant message of an unfinished run, or nothing.
   */
  readonly answerSource: 'final' | 'wrap-up' | 'last-message' | 'none'
  /** Settled tool calls, bounded to the most recent entries. */
  readonly tools: readonly DecisionSegmentToolFact[]
  /** Number of settled tool calls the child Session recorded. */
  readonly toolCalls: number
}

/** Usage of one cheap-segment phase; the work and wrap-up phases are reported apart. */
export interface DecisionSegmentPhaseUsage {
  /** Assistant responses the phase produced. */
  readonly requests: number
  /** Tokens those responses reported. */
  readonly tokens: number
  /** Wall time the phase took, in milliseconds. */
  readonly durationMs: number
}

/** Whether the reserved final report ran, and why it was entered. */
export interface DecisionSegmentWrapUp {
  /** Whether the host ended the work phase and asked for the report. */
  readonly entered: boolean
  /** Whether a final answer actually arrived from the wrap-up request. */
  readonly completed: boolean
  /** Work limit that triggered the wrap-up, when one did. */
  readonly reason?: string
}

/** What the handoff actually carried into this segment. */
export interface DecisionSegmentContext {
  /** Characters delivered. */
  readonly chars: number
  /** Configured complete budget. */
  readonly limitChars: number
  /** Parent tool results available in the Session. */
  readonly toolsAvailable: number
  /** Parent tool results delivered. */
  readonly toolsIncluded: number
  /** Parent tool results omitted for the budget or the entry cap. */
  readonly toolsOmitted: number
  /** Earlier cheap deliveries delivered. */
  readonly priorIncluded: number
  /** Parent conversation entries delivered; absent when none were carried. */
  readonly conversationIncluded?: number
  /** Whether a delivered value was shortened and marked. */
  readonly truncated: boolean
  /** SHA256 of the delivered text. */
  readonly digest: string
}

/** One child tool call and its recorded result, as host-observed evidence. */
export interface DecisionContinuationToolFact {
  /** Registered tool name. */
  readonly name: string
  /** Repository-relative path or bounded command the call targeted, when it named one. */
  readonly target?: string
  /** Whether the call's result carried an error. */
  readonly status: 'completed' | 'failed'
  /** Bounded text the child's result carried; the empty string means it carried none. */
  readonly result: string
  /** Whether `result` omits part of the source text. */
  readonly truncated: boolean
}

/**
 * Facts one shared-workspace continuation settles. Every field is something the
 * host observed; none of them decides whether the work is correct, complete, or
 * worth keeping.
 */
export interface DecisionContinuation {
  /** Lines added and removed by the retained workspace change, when the host could measure them. */
  readonly diffStat?: { readonly files: number; readonly insertions: number; readonly deletions: number }
  /** Most recent child tool calls with their bounded results, oldest first. */
  readonly tools: readonly DecisionContinuationToolFact[]
  /** Tool calls the child recorded without a result. */
  readonly unsettledCalls: number
  /** Whether the child was disposed and quiescent before the parent resumed. */
  readonly quiesced: boolean
  /** Exported patch carrying the retained change, when one was written. */
  readonly patchPath?: string
}

/** What the host observed after one delegated executor stopped. */
export interface DecisionSegmentSettlement {
  /** Observed disk and delivery state; see {@link DecisionSegmentSettlementKind}. */
  readonly kind: DecisionSegmentSettlementKind
  /** Why the executor stopped; never inferred from the changed-file count. */
  readonly stop: DecisionSegmentStop
  /** Repository-relative paths whose content differs from the segment start. */
  readonly files: readonly string[]
  /** The executor's final answer and settled tool calls. */
  readonly delivery: DecisionSegmentDelivery
  /** Whether the declared acceptance ran, and its result; `ran: false` means unexecuted, not failed. */
  readonly acceptance: { readonly command: string; readonly ran: boolean; readonly passed: boolean; readonly output: string }
  /** Child Session the host monitored, when it could resolve that session. */
  readonly childSessionId?: string
  /** Host-classified failure, e.g. `MALFORMED_RESPONSE`, `repeated_tool_call`, or `request_budget`. */
  readonly failureType?: string
  /** Directory holding the segment patch, hashes, settlement record, and child events, when configured. */
  readonly artifactDir?: string
  /** SHA256 of the exported patch file, when one was written. */
  readonly patchSha256?: string
  /** Completed assistant responses the executor produced. */
  readonly requests: number
  /** Prompt, cache, and completion tokens the executor reported. */
  readonly tokens: number
  /** Responses after which the executor reported no usage; unknown, never counted as zero. */
  readonly unknownUsageRequests: number
  /** Wall time the executor and its acceptance took, in milliseconds. */
  readonly durationMs: number
  /** Whether the host restored the segment-start file contents. */
  readonly rolledBack: boolean
  /** Facts a shared-workspace continuation settles; absent for the legacy settlement. */
  readonly continuation?: DecisionContinuation
  /** Usage of the work phase and of the reserved wrap-up phase, reported separately. */
  readonly phases?: { readonly work: DecisionSegmentPhaseUsage; readonly wrapUp: DecisionSegmentPhaseUsage }
  /** Whether the reserved final report ran and completed. */
  readonly wrapUp?: DecisionSegmentWrapUp
  /** What the handoff carried into this segment. */
  readonly context?: DecisionSegmentContext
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
  /** Observable settlement of a delegated segment; absent when nothing was delegated. */
  readonly settlement?: DecisionSegmentSettlement
  /** Wall time the delegated execution and its acceptance took, in milliseconds. */
  readonly waitMs?: number
}
