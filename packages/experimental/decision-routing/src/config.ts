/**
 * Loader configuration and its validation for experimental Decision routing.
 *
 * Undecided resource and policy values (deadline, state budget, route-fit
 * threshold) have no invented defaults: enabling a decision requires them
 * explicitly, and the route-fit question is omitted unless its threshold is
 * configured.
 *
 * @module @deepseek-ai/dsh-decision-routing/config
 */

import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cosmokit'
import { DEFAULT_EXECUTION_LABELS } from './execution.ts'
import type { HandoffLimits } from './handoff.ts'
import type { TaskContextSelectionLimits } from './task-context.ts'
import type { TaskPackageLimits } from './task-package.ts'
import { loadContextTokenizer, type ContextChunker } from './context-chunker.ts'
import { DEFAULT_CONTEXT_QUESTION, type ContextSelector } from './context-selector.ts'
import type { ContextBuilder } from './context-builder.ts'
import type {
  ContextPipelineConfig,
  DecisionCandidateConfig,
  DecisionContinuationMode,
  DecisionDelegationConfig,
  DecisionExecutionConfig,
  DecisionHandoffConfig,
  DecisionMode,
  DecisionWrapUpConfig,
  ExecutionLabels,
} from './types.ts'

/**
 * Native Decision route; `provider`, `model`, and `endpoint` are required
 * when routing is enabled. Schemastery materializes an omitted nested object as
 * `{}`, so they stay optional here and are validated where the route is resolved.
 */
export interface DecisionRouteConfig {
  /** Service identity recorded in Decision telemetry. */
  readonly provider?: string
  /** Wire protocol; defaults to System One. */
  readonly protocol?: 'system_one' | 'aixdecision'
  /** Native model id submitted as the request `model`. */
  readonly model?: string
  /** Complete HTTPS or HTTP URL of the selected Decision endpoint. */
  readonly endpoint?: string
  /** Environment variable holding the bearer credential; defaults to `DASHSCOPE_API_KEY`. */
  readonly apiKeyEnv?: string
  /** Total client deadline for one native call, in milliseconds. */
  readonly timeoutMs: number
  /** Optional JSONL audit file receiving one bounded record per native call. */
  readonly auditPath?: string
}

/** Limits applied to automatic loop model switching. */
export interface DecisionModelSwitchLimits {
  /** Maximum switches in one task run (one turn); defaults to 1. */
  readonly maxPerTask?: number
  /** Completed steps that must pass after a switch before another; defaults to 0. */
  readonly cooldownSteps?: number
  /** Tokens reserved for output, system prompt, and tools beyond measured history; defaults to 2048. */
  readonly reserveTokens?: number
  /**
   * A candidate applies to one step only. The next step starts from the first
   * non-candidate baseline unless the Decision selects the candidate again;
   * defaults to false, which keeps a selected candidate until it is reselected.
   */
  readonly oneStep?: boolean
  /**
   * When a one-step candidate step produced a failed tool call or a failing
   * test batch, restore the original model for the next step without a native
   * call. Defaults to true; ignored when `oneStep` is false.
   */
  readonly escalateOnFailure?: boolean
}

/** Plugin configuration accepted from the Loader. */
export interface DecisionRoutingConfig {
  /** Master switch; `false` performs no Decision call. */
  readonly enabled?: boolean
  /** Global mode; `shadow` observes, `apply` lets a valid suggestion change the request. */
  readonly mode?: DecisionMode
  /** Stage switches. */
  readonly stages?: {
    /** Whether a fresh task may consult the Decision service before Agent creation. */
    readonly taskStart?: boolean
    /** Whether each Agent Loop step may consult it before its selection is fixed. */
    readonly agentLoop?: boolean
  }
  /** Native Decision route. Required when routing is enabled. */
  readonly decision?: DecisionRouteConfig
  /** Allowed execution models; nothing outside this list is submitted. */
  readonly candidates?: DecisionCandidateConfig[]
  /** Per-feature mode for the current model's reasoning effort. */
  readonly effortSelection?: DecisionMode
  /** Per-feature mode for switching to an allowed candidate. */
  readonly modelSwitch?: DecisionMode
  /** Loop route-switch quota, cooldown, and context reserve. */
  readonly modelSwitchLimits?: DecisionModelSwitchLimits
  /** Abstain when the companion Noul answer is below this value; omitted means no Noul question. */
  readonly routeFitThreshold?: number
  /** Byte budget for the native `state` value. Required when routing is enabled. */
  readonly maxStateBytes?: number
  /** Byte budget for the bounded recent-tool-result summary. Required when the Agent Loop stage is enabled. */
  readonly maxToolSummaryBytes?: number
  /** Include the latest assistant statement for intent classification and optional delegation. */
  readonly evidence?: boolean
  /** Whether a loop step must follow at least one completed tool batch before it may consult the Decision service. */
  readonly requireToolBatch?: boolean
  /** Candidate models for private, host-verified execution of declared work segments. */
  readonly delegation?: DecisionDelegationConfig
  /** Host-triggered execution-label routing; independent of the task-start and loop stages. */
  readonly execution?: DecisionExecutionConfig
  /** Let the parent ask Jev to resolve one bounded requirements choice. */
  readonly clarification?: {
    /** Expose the requirements-choice tool. */
    readonly enabled?: boolean
    /** Minimum probability on a valid option for automatic selection. Defaults to 0.85. */
    readonly minProbability?: number
  }
}

/**
 * A Loader field the Plugins page may edit while the plugin runs. Schemastery
 * materializes a `.volatile()` field as a live reference, so the runtime reads
 * its current value at the point of use instead of the value it was parsed with.
 */
export type Live<T> = T | Volatile<T | undefined>

/** Loader configuration as `apply` receives it: the editable switches are live references. */
export interface DecisionRoutingRuntimeConfig
  extends Omit<DecisionRoutingConfig, 'enabled' | 'mode' | 'evidence' | 'requireToolBatch'> {
  /** Master switch; `false` performs no Decision call. */
  readonly enabled?: Live<boolean>
  /** Global mode; `shadow` observes, `apply` lets a valid suggestion change the request. */
  readonly mode?: Live<DecisionMode>
  /** Include the latest assistant statement for intent classification and optional delegation. */
  readonly evidence?: Live<boolean>
  /** Whether a loop step must follow at least one completed tool batch before it may consult the Decision service. */
  readonly requireToolBatch?: Live<boolean>
}

/**
 * Read one Loader field, whether it was parsed as a live reference or a value.
 * @param value - field value from the Loader's parsed configuration.
 * @returns the current value, or undefined when the field is absent.
 */
export function readLive<T>(value: Live<T> | undefined): T | undefined {
  if (value === undefined) return undefined
  const candidate = value as { readonly get?: () => T | undefined }
  return typeof candidate.get === 'function' ? candidate.get() : value as T
}

const modeSchema = z.union(['off', 'shadow', 'apply'])

/** Loader schema for the experimental Decision routing plugin. The four switches the
 * Plugins page edits are volatile, which is what makes the Host serve this namespace
 * to the configuration form and keeps their new values live without a reload. */
export const Config: z<DecisionRoutingConfig, DecisionRoutingRuntimeConfig> = z.object({
  enabled: z.boolean().volatile(),
  mode: modeSchema.volatile(),
  stages: z.object({
    taskStart: z.boolean(),
    agentLoop: z.boolean(),
  }),
  decision: z.object({
    provider: z.string(),
    protocol: z.union(['system_one', 'aixdecision']),
    model: z.string(),
    endpoint: z.string(),
    apiKeyEnv: z.string(),
    timeoutMs: z.number().step(1).min(1),
    auditPath: z.string(),
  }),
  candidates: z.array(z.object({
    id: z.string(),
    provider: z.string(),
    model: z.string(),
    effort: z.string(),
    description: z.string(),
  })),
  effortSelection: modeSchema,
  modelSwitch: modeSchema,
  modelSwitchLimits: z.object({
    maxPerTask: z.number().step(1).min(0),
    cooldownSteps: z.number().step(1).min(0),
    reserveTokens: z.number().step(1).min(1),
    oneStep: z.boolean(),
    escalateOnFailure: z.boolean(),
  }),
  routeFitThreshold: z.number().min(0).max(1),
  maxStateBytes: z.number().step(1).min(1),
  maxToolSummaryBytes: z.number().step(1).min(1),
  evidence: z.boolean().volatile(),
  requireToolBatch: z.boolean().volatile(),
  clarification: z.object({
    enabled: z.boolean(),
    minProbability: z.number().min(0).max(1),
  }),
  delegation: z.object({
    mode: modeSchema,
    continuation: z.union(['legacy', 'shared_workspace']),
    provider: z.string(),
    maxPerTask: z.number().step(1).min(0),
    offerAfterToolBatches: z.number().step(1).min(0),
    timeoutMs: z.number().step(1).min(1),
    acceptanceTimeoutMs: z.number().step(1).min(1),
    maxRequests: z.number().step(1).min(1),
    maxTokens: z.number().step(1).min(1),
    maxRequestsPerTask: z.number().step(1).min(1),
    maxTokensPerTask: z.number().step(1).min(1),
    wrapUp: z.object({
      reserveRequests: z.number().step(1).min(1),
      reserveTokens: z.number().step(1).min(1),
      reserveMs: z.number().step(1).min(1),
    }),
    childTools: z.object({
      allow: z.array(z.string()).default(['read', 'grep', 'glob', 'edit', 'write', 'pwsh']),
    }),
    handoff: z.object({
      maxChars: z.number().step(1).min(1),
      perToolChars: z.number().step(1).min(1),
      maxTools: z.number().step(1).min(1),
      perAnswerChars: z.number().step(1).min(1),
      maxConversation: z.number().step(1).min(1),
      perConversationChars: z.number().step(1).min(1),
    }),
    artifactDir: z.string(),
    candidates: z.array(z.object({
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      effort: z.string(),
      description: z.string(),
    })),
    auditPath: z.string(),
  }) as unknown as z<DecisionDelegationConfig>,
  execution: z.object({
    mode: modeSchema,
    trigger: z.union(['pre_generation', 'tool_batch']),
    package: z.object({
      enabled: z.boolean(),
      timeoutMs: z.number().step(1).min(1),
      goalChars: z.number().step(1).min(1),
      maxFiles: z.number().step(1).min(1),
      contextSelection: z.object({
        enabled: z.boolean(),
        maxCandidates: z.number().step(1).min(1),
        minProbability: z.number().min(0).max(1),
      }),
      contextPipeline: z.object({
        enabled: z.boolean(),
        maxTrajectoryBytes: z.number().step(1).min(1),
        chunker: z.object({
          strategy: z.union(['message', 'tool_call', 'code_block', 'fixed_tokens']),
          includeAssistant: z.boolean(),
          tokensPerUnit: z.number().step(1).min(1),
        }),
        tokenizer: z.object({ path: z.string(), configPath: z.string() }),
        selector: z.object({
          strategy: z.union(['jev', 'recent', 'none']),
          maxCandidates: z.number().step(1).min(1),
          question: z.string(),
          minProbability: z.number().min(0).max(1),
        }),
        builder: z.object({
          maxEvidenceTokens: z.number().step(1).min(0),
          maxUnits: z.number().step(1).min(1),
        }),
        experiment: z.object({
          directory: z.string(),
          replayFrom: z.string(),
          maxWorkspaceBytes: z.number().step(1).min(1),
          maxWorkspaceEntries: z.number().step(1).min(1),
        }),
        instructionsCount: z.number().step(1).min(1),
        instructionChars: z.number().step(1).min(1),
        deliverableChars: z.number().step(1).min(1),
      }),
    }),
    maxDecisionsPerTask: z.number().step(1).min(1),
    cooldownSteps: z.number().step(1).min(0),
    labels: z.object({
      strong: z.string(),
      cheap: z.string(),
    }),
    auditPath: z.string(),
  }),
})

/** Validated routing policy; values that are irrelevant while disabled stay absent. */
export interface ResolvedDecisionConfig {
  readonly enabled: boolean
  readonly mode: DecisionMode
  readonly taskStart: boolean
  readonly agentLoop: boolean
  readonly decision: ResolvedDecisionRoute | undefined
  readonly candidates: readonly DecisionCandidateConfig[]
  readonly effortSelection: DecisionMode
  readonly modelSwitch: DecisionMode
  readonly modelSwitchLimits: ResolvedModelSwitchLimits
  readonly routeFitThreshold: number | undefined
  readonly maxStateBytes: number | undefined
  readonly maxToolSummaryBytes: number | undefined
  /** Whether the loop state includes the latest assistant statement and optional delegation paths. */
  readonly evidence: boolean
  /** Whether loop steps without a completed tool batch keep the baseline without a native call. */
  readonly requireToolBatch: boolean
  /** Resolved delegation policy; absent when delegation is off or unconfigured. */
  readonly delegation: ResolvedDelegationConfig | undefined
  /** Resolved host-triggered execution routing; absent when its mode is `off`. */
  readonly execution: ResolvedExecutionConfig | undefined
  /** Automatic requirements choice policy, when opted in. */
  readonly clarification?: { readonly minProbability: number }
}

/** Validated delegation policy. */
export interface ResolvedDelegationConfig {
  readonly mode: DecisionMode
  /** How an executed segment is settled; `legacy` reserves a final report. */
  readonly continuation: DecisionContinuationMode
  readonly provider: string
  /** Segments one task run may delegate; `Infinity` when the configuration sets no cap. */
  readonly maxPerTask: number
  readonly offerAfterToolBatches: number
  readonly timeoutMs: number
  readonly acceptanceTimeoutMs: number
  /** Executor budget for one segment; every limit is checked after each response. */
  readonly budget: ResolvedSegmentBudget
  /** Final-report reserve carved out of those limits; absent for `shared_workspace`. */
  readonly wrapUp: ResolvedWrapUpConfig | undefined
  /** Explicit handoff text limits. */
  readonly handoff: HandoffLimits
  readonly childTools: { readonly allow: readonly string[] }
  readonly artifactDir: string | undefined
  readonly candidates: readonly DecisionCandidateConfig[]
  readonly auditPath: string | undefined
}

/** Validated executor budget for one delegated segment and the whole task run. */
export interface ResolvedSegmentBudget {
  readonly maxRequests: number
  readonly maxTokens: number
  readonly maxRequestsPerTask: number
  readonly maxTokensPerTask: number
}

/**
 * Final-report reserve inside one segment's limits. The reserve is a floor, so
 * a segment can never start with fewer than one work request and one report
 * request; configuration rejects a reserve that leaves no work.
 */
export interface ResolvedWrapUpConfig {
  readonly reserveRequests: number
  readonly reserveTokens: number
  readonly reserveMs: number
}

/** Validated host-triggered execution-label routing. */
export interface ResolvedExecutionConfig {
  readonly mode: DecisionMode
  readonly trigger: 'pre_generation' | 'tool_batch'
  readonly package: TaskPackageLimits
  readonly contextSelection?: TaskContextSelectionLimits
  readonly contextPipeline?: ResolvedContextPipeline
  readonly maxDecisionsPerTask: number
  readonly cooldownSteps: number
  readonly labels: ExecutionLabels
  readonly auditPath: string | undefined
}

/** Resolved policies shared by live dispatch and experiment replay. */
export interface ResolvedContextPipeline {
  readonly maxTrajectoryBytes: number
  readonly chunker: ContextChunker
  readonly selector: ContextSelector
  readonly builder: ContextBuilder
  readonly experiment?: ResolvedContextExperiment
  readonly packageDetails: NonNullable<TaskPackageLimits['details']>
}

/** Limits and output path for an isolated experiment capture or replay. */
export interface ResolvedContextExperiment {
  readonly directory: string
  readonly replayFrom?: string
  readonly maxWorkspaceBytes: number
  readonly maxWorkspaceEntries: number
}

/** Validated switch limits with defaults applied. */
export interface ResolvedModelSwitchLimits {
  readonly maxPerTask: number
  readonly cooldownSteps: number
  readonly reserveTokens: number
  readonly oneStep: boolean
  readonly escalateOnFailure: boolean
}

/** Native route after validation. */
export interface ResolvedDecisionRoute {
  readonly provider: string
  readonly protocol?: 'system_one' | 'aixdecision'
  readonly model: string
  readonly endpoint: string
  readonly apiKeyEnv: string
  readonly timeoutMs: number
  /** JSONL audit file for native calls; absent when not configured. */
  readonly auditPath?: string
}

const DEFAULT_API_KEY_ENV = 'DASHSCOPE_API_KEY'
const DEFAULT_MAX_SWITCHES_PER_TASK = 1
const DEFAULT_SWITCH_COOLDOWN_STEPS = 0
const DEFAULT_SWITCH_RESERVE_TOKENS = 2048
const DEFAULT_ONE_STEP_SWITCH = false
const DEFAULT_ESCALATE_ON_FAILURE = true

/** Validate one non-negative integer switch limit. */
function nonNegativeInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`decision-routing: modelSwitchLimits.${name} must be a non-negative integer`)
  }
  return value
}

/** Validate one positive integer delegation limit. */
function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`decision-routing: ${name} must be a positive integer`)
  }
  return value
}

function resolveContextPipeline(config: ContextPipelineConfig): ResolvedContextPipeline {
  const prefix = 'execution.package.contextPipeline'
  const strategy = config.chunker?.strategy ?? 'tool_call'
  const includeAssistant = config.chunker?.includeAssistant ?? strategy === 'message'
  const path = config.tokenizer?.path?.trim()
  const configPath = config.tokenizer?.configPath?.trim()
  if (Boolean(path) !== Boolean(configPath)) {
    throw new Error(`decision-routing: ${prefix}.tokenizer needs both path and configPath`)
  }
  const tokenizer = path && configPath ? loadContextTokenizer(path, configPath) : undefined
  let chunker: ContextChunker
  if (strategy === 'fixed_tokens') {
    if (tokenizer === undefined || config.chunker?.tokensPerUnit === undefined) {
      throw new Error(`decision-routing: ${prefix} fixed_tokens needs tokenizer files and chunker.tokensPerUnit`)
    }
    chunker = {
      strategy, includeAssistant, tokenizer,
      tokensPerUnit: positiveInteger(`${prefix}.chunker.tokensPerUnit`, config.chunker.tokensPerUnit),
    }
  } else {
    chunker = { strategy, includeAssistant }
  }
  const question = config.selector?.question?.trim() ?? DEFAULT_CONTEXT_QUESTION
  const minProbability = config.selector?.minProbability ?? 0.7
  const selectorStrategy = config.selector?.strategy ?? 'jev'
  if (selectorStrategy === 'jev' && !question.includes('{unitId}')) {
    throw new Error(`decision-routing: ${prefix}.selector.question must contain {unitId}`)
  }
  if (!Number.isFinite(minProbability) || minProbability < 0 || minProbability > 1) {
    throw new Error(`decision-routing: ${prefix}.selector.minProbability must be in [0, 1]`)
  }
  const maxEvidenceTokens = config.builder?.maxEvidenceTokens
  if (maxEvidenceTokens === undefined || !Number.isSafeInteger(maxEvidenceTokens) || maxEvidenceTokens < 0) {
    throw new Error(`decision-routing: ${prefix}.builder.maxEvidenceTokens must be a non-negative integer`)
  }
  const directory = config.experiment?.directory?.trim()
  const replayFrom = config.experiment?.replayFrom?.trim() || undefined
  if (replayFrom !== undefined && !directory) {
    throw new Error(`decision-routing: ${prefix}.experiment.replayFrom requires experiment.directory`)
  }
  return {
    maxTrajectoryBytes: positiveInteger(`${prefix}.maxTrajectoryBytes`, config.maxTrajectoryBytes ?? 1_048_576),
    chunker,
    selector: {
      strategy: selectorStrategy,
      question, minProbability,
      maxCandidates: positiveInteger(`${prefix}.selector.maxCandidates`, config.selector?.maxCandidates ?? 8),
    },
    builder: {
      maxEvidenceTokens,
      maxUnits: positiveInteger(`${prefix}.builder.maxUnits`, config.builder?.maxUnits ?? 12),
      ...tokenizer === undefined ? {} : { tokenizer },
    },
    packageDetails: {
      instructionsCount: positiveInteger(`${prefix}.instructionsCount`, config.instructionsCount ?? 4),
      instructionChars: positiveInteger(`${prefix}.instructionChars`, config.instructionChars ?? 180),
      deliverableChars: positiveInteger(`${prefix}.deliverableChars`, config.deliverableChars ?? 240),
    },
    ...directory ? { experiment: {
      directory,
      ...replayFrom === undefined ? {} : { replayFrom },
      maxWorkspaceBytes: positiveInteger(`${prefix}.experiment.maxWorkspaceBytes`, config.experiment?.maxWorkspaceBytes ?? 67_108_864),
      maxWorkspaceEntries: positiveInteger(`${prefix}.experiment.maxWorkspaceEntries`, config.experiment?.maxWorkspaceEntries ?? 10_000),
    } } : {},
  }
}

/** Apply documented defaults to the optional switch limits. */
function resolveSwitchLimits(limits: DecisionModelSwitchLimits | undefined): ResolvedModelSwitchLimits {
  const reserveTokens = limits?.reserveTokens ?? DEFAULT_SWITCH_RESERVE_TOKENS
  if (!Number.isInteger(reserveTokens) || reserveTokens <= 0) {
    throw new Error('decision-routing: modelSwitchLimits.reserveTokens must be a positive integer')
  }
  return {
    maxPerTask: nonNegativeInteger('maxPerTask', limits?.maxPerTask ?? DEFAULT_MAX_SWITCHES_PER_TASK),
    cooldownSteps: nonNegativeInteger('cooldownSteps', limits?.cooldownSteps ?? DEFAULT_SWITCH_COOLDOWN_STEPS),
    reserveTokens,
    oneStep: limits?.oneStep ?? DEFAULT_ONE_STEP_SWITCH,
    escalateOnFailure: limits?.escalateOnFailure ?? DEFAULT_ESCALATE_ON_FAILURE,
  }
}

/** Assert one non-empty trimmed string. */
function requiredString(name: string, value: string | undefined): string {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === '') {
    throw new Error(`decision-routing: ${name} must be a non-empty string`)
  }
  return trimmed
}

/** Validate the native endpoint as an http(s) URL. */
function endpointUrl(endpoint: string): string {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new Error('decision-routing: decision.endpoint must be an absolute URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('decision-routing: decision.endpoint must use http or https')
  }
  return endpoint
}

/** Reject duplicate, reserved, or empty candidate identities. */
function candidates(list: readonly DecisionCandidateConfig[]): readonly DecisionCandidateConfig[] {
  const seen = new Set<string>()
  return list.map((candidate) => {
    const id = requiredString('candidate id', candidate.id)
    if (id === 'current') throw new Error('decision-routing: "current" is reserved for the baseline route')
    if (seen.has(id)) throw new Error(`decision-routing: duplicate candidate id "${id}"`)
    seen.add(id)
    return {
      id,
      provider: requiredString(`candidate "${id}" provider`, candidate.provider),
      model: requiredString(`candidate "${id}" model`, candidate.model),
      ...candidate.effort === undefined ? {} : { effort: requiredString(`candidate "${id}" effort`, candidate.effort) },
      ...candidate.description === undefined ? {} : { description: candidate.description },
    }
  })
}

/** Validate the optional delegation policy. */
function resolveDelegation(
  config: DecisionDelegationConfig | undefined,
): ResolvedDelegationConfig | undefined {
  if (config === undefined) return undefined
  // Schemastery materializes an omitted nested object as `{}`; that is the
  // absence of a policy, not an invalid one.
  const configured: Partial<DecisionDelegationConfig> = config
  if ((configured.provider?.trim() ?? '') === '' && (configured.candidates?.length ?? 0) === 0) {
    return undefined
  }
  const mode = configured.mode ?? 'shadow'
  if (mode === 'off') return undefined
  const continuation = config.continuation ?? 'legacy'
  const provider = requiredString('delegation.provider', config.provider)
  // Delegation has no default cap: omitting the field lets a task run delegate
  // as many verified segments as the Decision asks for.
  const maxPerTask = config.maxPerTask === undefined
    ? Number.POSITIVE_INFINITY
    : nonNegativeInteger('maxPerTask', config.maxPerTask)
  const offerAfterToolBatches = nonNegativeInteger(
    'offerAfterToolBatches',
    config.offerAfterToolBatches ?? 1,
  )
  const timeoutMs = config.timeoutMs ?? 600_000
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('decision-routing: delegation.timeoutMs must be a positive integer')
  }
  const acceptanceTimeoutMs = config.acceptanceTimeoutMs ?? 120_000
  if (!Number.isInteger(acceptanceTimeoutMs) || acceptanceTimeoutMs <= 0) {
    throw new Error('decision-routing: delegation.acceptanceTimeoutMs must be a positive integer')
  }
  const budget: ResolvedSegmentBudget = {
    maxRequests: positiveInteger('delegation.maxRequests', config.maxRequests ?? 24),
    maxTokens: positiveInteger('delegation.maxTokens', config.maxTokens ?? 600_000),
    maxRequestsPerTask: positiveInteger(
      'delegation.maxRequestsPerTask',
      config.maxRequestsPerTask ?? 60,
    ),
    maxTokensPerTask: positiveInteger(
      'delegation.maxTokensPerTask',
      config.maxTokensPerTask ?? 1_200_000,
    ),
  }
  const delegationCandidates = candidates(config.candidates)
  if (delegationCandidates.length === 0) {
    throw new Error('decision-routing: delegation.candidates must not be empty')
  }
  if (continuation === 'shared_workspace') {
    const reserve: DecisionWrapUpConfig | undefined = config.wrapUp
    if (reserve !== undefined
      && (reserve.reserveRequests !== undefined || reserve.reserveTokens !== undefined
        || reserve.reserveMs !== undefined)) {
      throw new Error('decision-routing: delegation.wrapUp reserves a final report; '
        + 'shared_workspace reserves no report request and must not configure one')
    }
  }
  const wrapUp = continuation === 'shared_workspace' ? undefined : resolveWrapUp(config.wrapUp, budget, timeoutMs)
  const handoff = resolveHandoff(config.handoff)
  return {
    mode,
    continuation,
    provider,
    maxPerTask,
    offerAfterToolBatches,
    timeoutMs,
    acceptanceTimeoutMs,
    budget,
    wrapUp,
    handoff,
    childTools: { allow: config.childTools?.allow ?? ['read', 'grep', 'glob', 'edit', 'write', 'pwsh'] },
    artifactDir: config.artifactDir?.trim() || undefined,
    candidates: delegationCandidates,
    auditPath: config.auditPath?.trim() || undefined,
  }
}

/**
 * Resolve the final-report reserve. The reserve is two-sided: the segment must
 * keep at least one work request beside it, and the task-run totals must be
 * able to fund the same reserve for their last segment.
 * @param config - configured reserve, or undefined for the documented defaults.
 * @param budget - resolved per-segment and per-task-run limits.
 * @param timeoutMs - child deadline the wall-clock reserve is carved from.
 * @returns the validated reserve.
 * @throws when a reserve leaves no work request or exceeds a limit.
 */
function resolveWrapUp(
  config: DecisionWrapUpConfig | undefined,
  budget: ResolvedSegmentBudget,
  timeoutMs: number,
): ResolvedWrapUpConfig {
  const reserveRequests = positiveInteger('delegation.wrapUp.reserveRequests', config?.reserveRequests ?? 1)
  // The token and wall-clock defaults derive from their own limit so the reserve
  // always leaves work room: a fixed default would disable small test budgets.
  const defaultReserveTokens = Math.max(1, Math.min(60_000, Math.floor(budget.maxTokens / 4)))
  const defaultReserveMs = Math.max(1, Math.min(60_000, Math.floor(timeoutMs / 4)))
  const reserveTokens = positiveInteger('delegation.wrapUp.reserveTokens', config?.reserveTokens ?? defaultReserveTokens)
  const reserveMs = positiveInteger('delegation.wrapUp.reserveMs', config?.reserveMs ?? defaultReserveMs)
  if (budget.maxRequests - reserveRequests < 1) {
    throw new Error('decision-routing: delegation.wrapUp.reserveRequests must leave at least one work request in '
      + 'delegation.maxRequests')
  }
  if (budget.maxRequestsPerTask - reserveRequests < 1) {
    throw new Error('decision-routing: delegation.wrapUp.reserveRequests must leave at least one work request in '
      + 'delegation.maxRequestsPerTask')
  }
  if (reserveTokens >= budget.maxTokens) {
    throw new Error('decision-routing: delegation.wrapUp.reserveTokens must be less than delegation.maxTokens')
  }
  if (reserveTokens >= budget.maxTokensPerTask) {
    throw new Error('decision-routing: delegation.wrapUp.reserveTokens must be less than delegation.maxTokensPerTask')
  }
  if (reserveMs >= timeoutMs) {
    throw new Error('decision-routing: delegation.wrapUp.reserveMs must be less than delegation.timeoutMs')
  }
  return { reserveRequests, reserveTokens, reserveMs }
}

/**
 * Resolve the explicit handoff text limits.
 * @param config - configured limits, or undefined for the documented defaults.
 * @returns the validated limits.
 * @throws when a body budget cannot fit inside the complete budget.
 */
function resolveHandoff(config: DecisionHandoffConfig | undefined): HandoffLimits {
  const maxChars = positiveInteger('delegation.handoff.maxChars', config?.maxChars ?? 16_000)
  const perToolChars = positiveInteger('delegation.handoff.perToolChars', config?.perToolChars ?? 1_500)
  const maxTools = positiveInteger('delegation.handoff.maxTools', config?.maxTools ?? 12)
  const perAnswerChars = positiveInteger('delegation.handoff.perAnswerChars', config?.perAnswerChars ?? 2_000)
  const maxConversation = positiveInteger('delegation.handoff.maxConversation', config?.maxConversation ?? 8)
  const perConversationChars = positiveInteger(
    'delegation.handoff.perConversationChars',
    config?.perConversationChars ?? 4_000,
  )
  if (perToolChars >= maxChars) {
    throw new Error('decision-routing: delegation.handoff.perToolChars must be less than delegation.handoff.maxChars')
  }
  if (perAnswerChars >= maxChars) {
    throw new Error('decision-routing: delegation.handoff.perAnswerChars must be less than delegation.handoff.maxChars')
  }
  if (perConversationChars >= maxChars) {
    throw new Error('decision-routing: delegation.handoff.perConversationChars must be less than '
      + 'delegation.handoff.maxChars')
  }
  return { maxChars, perToolChars, maxTools, perAnswerChars, maxConversation, perConversationChars }
}

/**
 * Validate the optional host-triggered execution routing.
 *
 * The automatic trigger replaces every identity-bearing judgment: it submits
 * only the two execution labels, so the task-start and loop stages, effort
 * selection, and route switching must be off and exactly one cheap executor
 * must be configured. Isolation fails at load instead of silently skipping a
 * configured stage, and the decision budget is explicit because every judgment
 * is one native call.
 * @param config - the `execution` configuration section.
 * @param context - resolved stages, feature modes, candidates, and delegation.
 * @returns the resolved policy, or undefined when the mode is `off`.
 * @throws when the mode conflicts with another stage or lacks a required value.
 */
function resolveExecution(
  config: DecisionExecutionConfig | undefined,
  context: {
    readonly active: boolean
    readonly taskStart: boolean
    readonly agentLoop: boolean
    readonly effortSelection: DecisionMode
    readonly modelSwitch: DecisionMode
    readonly delegation: ResolvedDelegationConfig | undefined
  },
): ResolvedExecutionConfig | undefined {
  const mode = config?.mode ?? 'off'
  if (mode === 'off') return undefined
  if (!context.active) {
    throw new Error('decision-routing: execution.mode requires enabled routing (enabled: true, mode: shadow or apply)')
  }
  const conflicts: string[] = []
  if (context.taskStart) conflicts.push('stages.taskStart: false')
  if (context.agentLoop) conflicts.push('stages.agentLoop: false')
  if (context.effortSelection !== 'off') conflicts.push('effortSelection: off')
  if (context.modelSwitch !== 'off') conflicts.push('modelSwitch: off')
  if (conflicts.length > 0) {
    throw new Error('decision-routing: execution routing replaces the identity-bearing stages; set '
      + conflicts.join(', '))
  }
  const delegation = context.delegation
  if (delegation === undefined) {
    throw new Error('decision-routing: execution routing requires delegation.provider and one delegation candidate')
  }
  if (delegation.candidates.length !== 1) {
    throw new Error('decision-routing: execution routing maps the cheap label to exactly one delegation candidate')
  }
  const maxDecisionsPerTask = config?.maxDecisionsPerTask
  if (maxDecisionsPerTask === undefined) {
    throw new Error('decision-routing: execution.maxDecisionsPerTask is required when execution routing is enabled')
  }
  if (!Number.isInteger(maxDecisionsPerTask) || maxDecisionsPerTask <= 0) {
    throw new Error('decision-routing: execution.maxDecisionsPerTask must be a positive integer')
  }
  const cooldownSteps = config?.cooldownSteps ?? 0
  if (!Number.isInteger(cooldownSteps) || cooldownSteps < 0) {
    throw new Error('decision-routing: execution.cooldownSteps must be a non-negative integer')
  }
  const labels: ExecutionLabels = {
    strong: config?.labels?.strong?.trim() || DEFAULT_EXECUTION_LABELS.strong,
    cheap: config?.labels?.cheap?.trim() || DEFAULT_EXECUTION_LABELS.cheap,
  }
  assertLabelsAnonymized(labels, delegation.candidates)
  const trigger = config?.trigger ?? 'pre_generation'
  const packageEnabled = config?.package?.enabled ?? true
  const contextSelection = config?.package?.contextSelection
  const pipelineConfig = config?.package?.contextPipeline
  let contextPipeline: ResolvedContextPipeline | undefined
  if (pipelineConfig?.enabled === true) {
    if (!packageEnabled || trigger !== 'pre_generation' || mode !== 'apply' || delegation.mode !== 'apply') {
      throw new Error('decision-routing: contextPipeline requires an enabled pre_generation package and apply modes')
    }
    if (contextSelection?.enabled === true) {
      throw new Error('decision-routing: choose contextPipeline or contextSelection')
    }
    contextPipeline = resolveContextPipeline(pipelineConfig)
  }
  let contextLimits: TaskContextSelectionLimits | undefined
  if (contextSelection?.enabled === true) {
    if (!packageEnabled || trigger !== 'pre_generation') {
      throw new Error('decision-routing: execution.package.contextSelection requires an enabled pre_generation package')
    }
    const minProbability = contextSelection.minProbability
    if (minProbability === undefined || !Number.isFinite(minProbability) || minProbability < 0 || minProbability > 1) {
      throw new Error('decision-routing: execution.package.contextSelection.minProbability must be in [0, 1]')
    }
    contextLimits = {
      maxCandidates: positiveInteger('execution.package.contextSelection.maxCandidates', contextSelection.maxCandidates ?? 0),
      minProbability,
    }
  }
  return {
    mode,
    trigger,
    package: {
      enabled: packageEnabled,
      timeoutMs: positiveInteger('execution.package.timeoutMs', config?.package?.timeoutMs ?? 30_000),
      goalChars: positiveInteger('execution.package.goalChars', config?.package?.goalChars ?? 200),
      maxFiles: positiveInteger('execution.package.maxFiles', config?.package?.maxFiles ?? 8),
      ...contextPipeline === undefined ? {} : { details: contextPipeline.packageDetails },
    },
    ...contextLimits === undefined ? {} : { contextSelection: contextLimits },
    ...contextPipeline === undefined ? {} : { contextPipeline },
    maxDecisionsPerTask,
    cooldownSteps,
    labels,
    auditPath: config?.auditPath?.trim() || undefined,
  }
}

/**
 * Refuse label text that names the configured executor. The Decision must
 * choose between two labels rather than between two model identities.
 * @param labels - resolved label descriptions.
 * @param candidates - the configured cheap executor.
 * @throws when a description contains a candidate id, provider, or model id.
 */
function assertLabelsAnonymized(
  labels: ExecutionLabels,
  candidates: readonly DecisionCandidateConfig[],
): void {
  for (const label of ['strong', 'cheap'] as const) {
    const text = labels[label].toLowerCase()
    for (const candidate of candidates) {
      for (const identity of [candidate.id, candidate.provider, candidate.model]) {
        if (identity.trim().length >= 3 && text.includes(identity.trim().toLowerCase())) {
          throw new Error(`decision-routing: execution.labels.${label} must not name the configured executor`)
        }
      }
    }
  }
}

/**
 * Validate the untrusted Loader configuration.
 * @param config - plugin configuration supplied by the Loader.
 * @returns immutable routing policy.
 * @throws when an enabled decision lacks a usable native route or resource budget.
 */
export function resolveConfig(config: DecisionRoutingRuntimeConfig): ResolvedDecisionConfig {
  const enabled = readLive(config.enabled) ?? false
  const mode = readLive(config.mode) ?? 'shadow'
  const agentLoop = config.stages?.agentLoop ?? false
  const resolvedCandidates = candidates(config.candidates ?? [])
  const routeFitThreshold = config.routeFitThreshold
  if (routeFitThreshold !== undefined && (routeFitThreshold < 0 || routeFitThreshold > 1)) {
    throw new Error('decision-routing: routeFitThreshold must be between 0 and 1')
  }
  const modelSwitchLimits = resolveSwitchLimits(config.modelSwitchLimits)
  const delegation = resolveDelegation(config.delegation)
  // The four editable switches stay live references, so the Plugins page can
  // turn routing on or off without reloading the profile.
  const liveSwitches = {
    get enabled(): boolean { return readLive(config.enabled) ?? false },
    get mode(): DecisionMode { return readLive(config.mode) ?? 'shadow' },
    get evidence(): boolean { return readLive(config.evidence) ?? false },
    get requireToolBatch(): boolean { return readLive(config.requireToolBatch) ?? false },
  }

  const active = enabled && mode !== 'off'
  const minClarificationProbability = config.clarification?.minProbability ?? 0.85
  if (config.clarification?.enabled === true
    && (!Number.isFinite(minClarificationProbability) || minClarificationProbability < 0 || minClarificationProbability > 1)) {
    throw new Error('decision-routing: clarification.minProbability must be in [0, 1]')
  }
  const clarification = config.clarification?.enabled === true
    ? { clarification: { minProbability: minClarificationProbability } }
    : {}
  const taskStart = config.stages?.taskStart ?? true
  const effortSelection = config.effortSelection ?? 'shadow'
  const modelSwitch = config.modelSwitch ?? 'shadow'
  const execution = resolveExecution(config.execution, {
    active,
    taskStart,
    agentLoop,
    effortSelection,
    modelSwitch,
    delegation,
  })
  if (delegation?.continuation === 'shared_workspace' && execution?.trigger === 'tool_batch') {
    throw new Error('decision-routing: shared_workspace continuation runs before generation; '
      + 'set execution.trigger: pre_generation')
  }
  const decision = config.decision
  const routeConfigured = decision !== undefined
    && ((decision.provider?.trim() ?? '') !== ''
      || (decision.model?.trim() ?? '') !== ''
      || (decision.endpoint?.trim() ?? '') !== '')
  if (!routeConfigured) {
    if (active) throw new Error('decision-routing: decision is required when routing is enabled')
    return {
      ...liveSwitches,
      ...clarification,
      taskStart,
      agentLoop,
      decision: undefined,
      candidates: resolvedCandidates,
      effortSelection,
      modelSwitch,
      modelSwitchLimits,
      routeFitThreshold,
      maxStateBytes: undefined,
      maxToolSummaryBytes: undefined,
      delegation,
      execution,
    }
  }

  if (active && config.maxStateBytes === undefined) {
    throw new Error('decision-routing: maxStateBytes is required when routing is enabled')
  }
  const timeoutMs = decision.timeoutMs
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('decision-routing: decision.timeoutMs must be a positive integer')
  }
  const maxStateBytes = config.maxStateBytes
  const needsToolSummary = agentLoop || execution !== undefined
  const maxToolSummaryBytes = needsToolSummary ? config.maxToolSummaryBytes : undefined
  if (agentLoop && maxStateBytes !== undefined) {
    if (maxToolSummaryBytes === undefined) {
      if (active) throw new Error('decision-routing: maxToolSummaryBytes is required when stages.agentLoop is enabled')
    } else if (!Number.isInteger(maxToolSummaryBytes) || maxToolSummaryBytes <= 0) {
      throw new Error('decision-routing: maxToolSummaryBytes must be a positive integer')
    } else if (maxToolSummaryBytes >= maxStateBytes) {
      throw new Error('decision-routing: maxToolSummaryBytes must be less than maxStateBytes')
    }
  }
  if (execution !== undefined && maxStateBytes !== undefined) {
    if (maxToolSummaryBytes === undefined) {
      throw new Error('decision-routing: maxToolSummaryBytes is required when execution routing is enabled')
    }
    if (!Number.isInteger(maxToolSummaryBytes) || maxToolSummaryBytes <= 0) {
      throw new Error('decision-routing: maxToolSummaryBytes must be a positive integer')
    }
    if (maxToolSummaryBytes >= maxStateBytes) {
      throw new Error('decision-routing: maxToolSummaryBytes must be less than maxStateBytes')
    }
  }
  return {
    ...liveSwitches,
    ...clarification,
    taskStart,
    agentLoop,
    decision: {
      provider: requiredString('decision.provider', decision.provider),
      ...decision.protocol === undefined ? {} : { protocol: decision.protocol },
      model: requiredString('decision.model', decision.model),
      endpoint: endpointUrl(requiredString('decision.endpoint', decision.endpoint)),
      apiKeyEnv: decision.apiKeyEnv?.trim() || DEFAULT_API_KEY_ENV,
      timeoutMs,
      ...(decision.auditPath === undefined || decision.auditPath.trim() === ''
        ? {}
        : { auditPath: decision.auditPath.trim() }),
    },
    candidates: resolvedCandidates,
    effortSelection,
    modelSwitch,
    modelSwitchLimits,
    routeFitThreshold,
    maxStateBytes,
    maxToolSummaryBytes: needsToolSummary && maxStateBytes !== undefined ? maxToolSummaryBytes : undefined,
    delegation,
    execution,
  }
}

/**
 * Whether this policy permits any native call during task start.
 * @param config - validated routing policy.
 * @returns whether the task-start stage may call the native service.
 */
export function taskStartEnabled(config: ResolvedDecisionConfig): boolean {
  return config.enabled
    && config.mode !== 'off'
    && config.taskStart
    && config.decision !== undefined
    && config.maxStateBytes !== undefined
}

/**
 * Whether this policy permits a native call while resolving one Agent Loop step.
 * @param config - validated routing policy.
 * @returns whether the Agent Loop stage may call the native service.
 */
export function agentLoopEnabled(config: ResolvedDecisionConfig): boolean {
  return config.enabled
    && config.mode !== 'off'
    && config.agentLoop
    && config.decision !== undefined
    && config.maxStateBytes !== undefined
    && config.maxToolSummaryBytes !== undefined
}

/**
 * Whether this policy lets the host ask the Decision before a write dispatch.
 * @param config - validated routing policy.
 * @returns whether the automatic execution trigger may submit a judgment.
 */
export function executionEnabled(config: ResolvedDecisionConfig): boolean {
  return config.enabled
    && config.mode !== 'off'
    && config.execution !== undefined
    && config.decision !== undefined
    && config.maxStateBytes !== undefined
    && config.maxToolSummaryBytes !== undefined
}
