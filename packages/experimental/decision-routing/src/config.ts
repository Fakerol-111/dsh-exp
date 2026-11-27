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

import { dirname } from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cosmokit'
import type {
  DecisionCandidateConfig,
  DecisionCandidateGenerationConfig,
  DecisionDelegationConfig,
  DecisionMode,
  DecisionRecoveryConfig,
} from './types.ts'
import {
  resolveSettlementConfig,
  type DecisionSettlementConfig,
  type ResolvedSettlementConfig,
} from './settlement.ts'

/**
 * Native Alibaba Decision route; `provider`, `model`, and `endpoint` are required
 * when routing is enabled. Schemastery materializes an omitted nested object as
 * `{}`, so they stay optional here and are validated where the route is resolved.
 */
export interface DecisionRouteConfig {
  /** Service identity recorded in Decision telemetry. */
  readonly provider?: string
  /** Native model id submitted as the request `model`. */
  readonly model?: string
  /** Complete `POST /compatible-mode/v1/systemone` URL. */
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
  /** Host-side checkpoint verification, settlement, and per-request budget gate. */
  readonly settlement?: DecisionSettlementConfig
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
  delegation: z.object({
    mode: modeSchema,
    provider: z.string(),
    maxPerTask: z.number().step(1).min(0),
    offerAfterToolBatches: z.number().step(1).min(0),
    timeoutMs: z.number().step(1).min(1),
    acceptanceTimeoutMs: z.number().step(1).min(1),
    maxToolArgumentErrors: z.number().step(1).min(1),
    editLimit: z.number().step(1).min(1),
    candidates: z.array(z.object({
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      effort: z.string(),
      description: z.string(),
    })),
    auditPath: z.string(),
    candidateGeneration: z.object({
      enabled: z.boolean(),
      windowSteps: z.number().step(1).min(1),
      minFiles: z.number().step(1).min(1),
      maxProposals: z.number().step(1).min(0),
      requireFailingCheck: z.boolean(),
      auditPath: z.string(),
    }),
    recovery: z.object({
      enabled: z.boolean(),
      maxAttempts: z.number().step(1).min(1),
      totalTokenBudget: z.number().step(1).min(1),
      totalTimeoutMs: z.number().step(1).min(1),
      artifactDir: z.string(),
    }),
  }) as unknown as z<DecisionDelegationConfig>,
  settlement: z.object({
    enabled: z.boolean(),
    applyTo: z.union(['top-level', 'subagent', 'all']),
    checkpoint: z.object({
      id: z.string(),
      command: z.string(),
      label: z.string(),
    }),
    sequence: z.array(z.object({
      id: z.string(),
      command: z.string(),
      label: z.string(),
    })),
    maxRuns: z.number().step(1).min(1),
    checkTimeoutMs: z.number().step(1).min(1),
    artifactDir: z.string(),
    continueAfterPass: z.boolean(),
    budget: z.object({
      totalTokens: z.number().step(1).min(0),
      spentTokens: z.number().step(1).min(0),
      totalRequests: z.number().step(1).min(0),
      spentRequests: z.number().step(1).min(0),
      totalMs: z.number().step(1).min(0),
      spentMs: z.number().step(1).min(0),
    }),
  }) as unknown as z<DecisionSettlementConfig>,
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
  /** Resolved checkpoint settlement policy; absent when the mechanism is off. */
  readonly settlement: ResolvedSettlementConfig | undefined
}

/** Validated delegation policy. */
export interface ResolvedDelegationConfig {
  readonly mode: DecisionMode
  readonly provider: string
  /** Segments one task run may delegate; `Infinity` when the configuration sets no cap. */
  readonly maxPerTask: number
  readonly offerAfterToolBatches: number
  readonly timeoutMs: number
  readonly acceptanceTimeoutMs: number
  /** Child tool-schema rejection limit; omission leaves this limit disabled. */
  readonly maxToolArgumentErrors?: number
  /** Characters one edit/write string field may carry; omission leaves it unbounded. */
  readonly editLimit: number | undefined
  readonly candidates: readonly DecisionCandidateConfig[]
  readonly auditPath: string | undefined
  /** Host-derived candidate policy; `enabled: false` leaves the parent the only nominator. */
  readonly candidateGeneration: ResolvedCandidateConfig
  /** Resolved failed-attempt recovery; `enabled: false` keeps the single-attempt behavior. */
  readonly recovery: ResolvedRecoveryConfig
}

/**
 * Validated candidate-generation policy. Every field only decides when the host
 * may propose; none of them selects an executor or scores suitability.
 */
export interface ResolvedCandidateConfig {
  readonly enabled: boolean
  readonly windowSteps: number
  readonly minFiles: number
  readonly maxProposals: number
  readonly requireFailingCheck: boolean
  readonly auditPath: string | undefined
}

/** Validated failed-attempt recovery policy. */
export interface ResolvedRecoveryConfig {
  readonly enabled: boolean
  /** Attempts one logical task may run, including the first. */
  readonly maxAttempts: number
  /** Shared token ceiling across attempts; absent leaves the chain uncapped. */
  readonly totalTokenBudget: number | undefined
  /** Shared wall-clock ceiling across attempts. */
  readonly totalTimeoutMs: number
  /** Directory receiving site patches and recovery packs; absent writes none. */
  readonly artifactDir: string | undefined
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

/** Apply documented defaults to the optional candidate-generation policy. */
function resolveCandidateGeneration(
  config: DecisionCandidateGenerationConfig | undefined,
): ResolvedCandidateConfig {
  const windowSteps = config?.windowSteps ?? 6
  if (!Number.isInteger(windowSteps) || windowSteps < 1) {
    throw new Error('decision-routing: delegation.candidateGeneration.windowSteps must be a positive integer')
  }
  const minFiles = config?.minFiles ?? 2
  if (!Number.isInteger(minFiles) || minFiles < 1) {
    throw new Error('decision-routing: delegation.candidateGeneration.minFiles must be a positive integer')
  }
  const maxProposals = config?.maxProposals ?? 3
  if (!Number.isInteger(maxProposals) || maxProposals < 0) {
    throw new Error('decision-routing: delegation.candidateGeneration.maxProposals must be a non-negative integer')
  }
  return {
    enabled: config?.enabled ?? false,
    windowSteps,
    minFiles,
    maxProposals,
    requireFailingCheck: config?.requireFailingCheck ?? true,
    auditPath: config?.auditPath?.trim() || undefined,
  }
}

/** Validate the optional delegation policy. */
function resolveDelegation(
  config: Partial<DecisionDelegationConfig> | undefined,
): ResolvedDelegationConfig | undefined {
  if (config === undefined) return undefined
  // Schemastery materializes an omitted nested object as `{}`; that is the
  // absence of a policy, not an invalid one.
  if ((config.provider?.trim() ?? '') === '' && (config.candidates?.length ?? 0) === 0) {
    return undefined
  }
  const mode = config.mode ?? 'shadow'
  if (mode === 'off') return undefined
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
  const maxToolArgumentErrors = config.maxToolArgumentErrors
  if (maxToolArgumentErrors !== undefined && (!Number.isSafeInteger(maxToolArgumentErrors) || maxToolArgumentErrors < 1)) {
    throw new Error('decision-routing: delegation.maxToolArgumentErrors must be a positive safe integer')
  }
  const editLimit = config.editLimit
  if (editLimit !== undefined && (!Number.isSafeInteger(editLimit) || editLimit < 1)) {
    throw new Error('decision-routing: delegation.editLimit must be a positive safe integer')
  }
  const delegationCandidates = candidates(config.candidates ?? [])
  if (delegationCandidates.length === 0) {
    throw new Error('decision-routing: delegation.candidates must not be empty')
  }
  const auditPath = config.auditPath?.trim() || undefined
  return {
    mode,
    provider,
    maxPerTask,
    offerAfterToolBatches,
    timeoutMs,
    acceptanceTimeoutMs,
    ...maxToolArgumentErrors === undefined ? {} : { maxToolArgumentErrors },
    editLimit,
    candidates: delegationCandidates,
    auditPath,
    candidateGeneration: resolveCandidateGeneration(config.candidateGeneration),
    recovery: resolveRecovery(config.recovery, timeoutMs, auditPath),
  }
}

/**
 * Validate the failed-attempt recovery policy. Recovery is opt-in: an absent
 * block, or `enabled: false`, keeps the single-attempt rollback behavior.
 * @param config - recovery block from the Loader, when supplied.
 * @param attemptTimeoutMs - per-attempt child deadline the chain budget defaults from.
 * @param auditPath - delegation audit file whose directory receives artifacts by default.
 * @returns the resolved policy, always present.
 */
function resolveRecovery(
  config: DecisionRecoveryConfig | undefined,
  attemptTimeoutMs: number,
  auditPath: string | undefined,
): ResolvedRecoveryConfig {
  const disabled: ResolvedRecoveryConfig = {
    enabled: false,
    maxAttempts: 1,
    totalTokenBudget: undefined,
    totalTimeoutMs: attemptTimeoutMs,
    artifactDir: undefined,
  }
  if (config === undefined || config.enabled !== true) return disabled
  const maxAttempts = nonNegativeInteger('delegation.recovery.maxAttempts', config.maxAttempts ?? 2)
  if (maxAttempts < 2) {
    throw new Error('decision-routing: delegation.recovery.maxAttempts must be at least 2 when recovery is enabled')
  }
  const totalTokenBudget = config.totalTokenBudget
  if (totalTokenBudget !== undefined && (!Number.isInteger(totalTokenBudget) || totalTokenBudget <= 0)) {
    throw new Error('decision-routing: delegation.recovery.totalTokenBudget must be a positive integer')
  }
  const totalTimeoutMs = config.totalTimeoutMs ?? attemptTimeoutMs * maxAttempts
  if (!Number.isInteger(totalTimeoutMs) || totalTimeoutMs <= 0) {
    throw new Error('decision-routing: delegation.recovery.totalTimeoutMs must be a positive integer')
  }
  const artifactDir = config.artifactDir?.trim()
    || (auditPath === undefined ? undefined : dirname(auditPath))
  return { enabled: true, maxAttempts, totalTokenBudget, totalTimeoutMs, artifactDir }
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
  // Settlement is host-side and independent of the Decision client: it mounts
  // whenever it is enabled, including a pin with no native route at all.
  const settlement = config.settlement?.enabled === true
    ? resolveSettlementConfig(config.settlement)
    : undefined
  // The four editable switches stay live references, so the Plugins page can
  // turn routing on or off without reloading the profile.
  const liveSwitches = {
    get enabled(): boolean { return readLive(config.enabled) ?? false },
    get mode(): DecisionMode { return readLive(config.mode) ?? 'shadow' },
    get evidence(): boolean { return readLive(config.evidence) ?? false },
    get requireToolBatch(): boolean { return readLive(config.requireToolBatch) ?? false },
  }

  const active = enabled && mode !== 'off'
  const decision = config.decision
  const routeConfigured = decision !== undefined
    && ((decision.provider?.trim() ?? '') !== ''
      || (decision.model?.trim() ?? '') !== ''
      || (decision.endpoint?.trim() ?? '') !== '')
  if (!routeConfigured) {
    if (active) throw new Error('decision-routing: decision is required when routing is enabled')
    return {
      ...liveSwitches,
      taskStart: config.stages?.taskStart ?? true,
      agentLoop,
      decision: undefined,
      candidates: resolvedCandidates,
      effortSelection: config.effortSelection ?? 'shadow',
      modelSwitch: config.modelSwitch ?? 'shadow',
      modelSwitchLimits,
      routeFitThreshold,
      maxStateBytes: undefined,
      maxToolSummaryBytes: undefined,
      delegation,
      settlement,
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
  const maxToolSummaryBytes = agentLoop ? config.maxToolSummaryBytes : undefined
  if (agentLoop && maxStateBytes !== undefined) {
    if (maxToolSummaryBytes === undefined) {
      if (active) throw new Error('decision-routing: maxToolSummaryBytes is required when stages.agentLoop is enabled')
    } else if (!Number.isInteger(maxToolSummaryBytes) || maxToolSummaryBytes <= 0) {
      throw new Error('decision-routing: maxToolSummaryBytes must be a positive integer')
    } else if (maxToolSummaryBytes >= maxStateBytes) {
      throw new Error('decision-routing: maxToolSummaryBytes must be less than maxStateBytes')
    }
  }
  return {
    ...liveSwitches,
    taskStart: config.stages?.taskStart ?? true,
    agentLoop,
    decision: {
      provider: requiredString('decision.provider', decision.provider),
      model: requiredString('decision.model', decision.model),
      endpoint: endpointUrl(requiredString('decision.endpoint', decision.endpoint)),
      apiKeyEnv: decision.apiKeyEnv?.trim() || DEFAULT_API_KEY_ENV,
      timeoutMs,
      ...(decision.auditPath === undefined || decision.auditPath.trim() === ''
        ? {}
        : { auditPath: decision.auditPath.trim() }),
    },
    candidates: resolvedCandidates,
    effortSelection: config.effortSelection ?? 'shadow',
    modelSwitch: config.modelSwitch ?? 'shadow',
    modelSwitchLimits,
    routeFitThreshold,
    maxStateBytes,
    maxToolSummaryBytes: agentLoop && maxStateBytes !== undefined ? maxToolSummaryBytes : undefined,
    delegation,
    settlement,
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
