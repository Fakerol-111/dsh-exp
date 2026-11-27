/**
 * Host checkpoint settlement: the host runs the frozen checkpoint check at a
 * safe step boundary, and when the current checkpoint and its necessary
 * regression both pass, it saves the verified site and stops the executor.
 *
 * The mechanism owns three decisions the model must not make for itself:
 *
 * - **whether the work is done**: only a host-run check settles a checkpoint.
 *   A model statement, a successful tool call, or a clean turn ending is not
 *   evidence.
 * - **when the next request may start**: the gate runs inside `agent/pre-step`,
 *   after the previous step's tool batch settled and before the next model
 *   request is dispatched. The model cannot edit the workspace while the check
 *   reads it, and an exhausted budget refuses the next request instead of
 *   discovering the overrun afterwards.
 * - **why the executor stopped**: a verified checkpoint ends the attempt as a
 *   controlled completion (`hostStopReason: checkpoint_verified`, the child's
 *   own stop reason recorded separately), never as a model decision or a
 *   recovered failure.
 *
 * @module @deepseek-ai/dsh-decision-routing/settlement
 */

import { createHash, randomUUID } from 'node:crypto'
import { exec } from 'node:child_process'
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { buildSitePatch, describeFile, type SiteChange, type SiteFile } from './recovery.ts'
import { changedSet, snapshot, treeDigest, type FileSnapshot } from './workspace.ts'

const runCommand = promisify(exec)

/** One checkpoint the host can verify on its own. */
export interface SettlementCheckpoint {
  /** Stable checkpoint id, recorded in every ledger line. */
  readonly id: string
  /** One command line the host runs verbatim from the workspace root. */
  readonly command: string
  /** One-line purpose, forwarded to the model when the check fails. */
  readonly label?: string
}

/** Budget the host enforces per request, across every session of one logical task. */
export interface SettlementBudgetConfig {
  /** Whole-chain token ceiling; absent leaves tokens uncapped. */
  readonly totalTokens?: number
  /** Tokens the chain already spent before this session started. */
  readonly spentTokens?: number
  /** Whole-chain request ceiling; absent leaves requests uncapped. */
  readonly totalRequests?: number
  /** Requests the chain already sent before this session started. */
  readonly spentRequests?: number
  /** Whole-chain wall-clock ceiling in milliseconds; absent leaves time uncapped. */
  readonly totalMs?: number
  /** Milliseconds the chain already ran before this session started. */
  readonly spentMs?: number
}

/** Loader configuration for checkpoint settlement. */
export interface DecisionSettlementConfig {
  /** Whether the host verifies and settles checkpoints; defaults to false. */
  readonly enabled?: boolean
  /** Sessions the mechanism applies to; defaults to `top-level`. */
  readonly applyTo?: 'top-level' | 'subagent' | 'all'
  /** The checkpoint this session is responsible for. */
  readonly checkpoint: SettlementCheckpoint
  /**
   * Ordered checkpoints a delegated chain advances through, one per execution
   * attempt. Absent leaves every attempt on {@link checkpoint}.
   */
  readonly sequence?: readonly SettlementCheckpoint[]
  /** Non-cached host checks one session may run; defaults to 4. */
  readonly maxRuns?: number
  /** One check's deadline in milliseconds; defaults to 300000. */
  readonly checkTimeoutMs?: number
  /** Directory receiving patches, check logs, and the ledger; defaults to a temporary directory. */
  readonly artifactDir?: string
  /** Whole-chain budget the gate enforces before every request. */
  readonly budget?: SettlementBudgetConfig
  /** Keep the executor alive after the checkpoint passes; defaults to false (settle and stop). */
  readonly continueAfterPass?: boolean
}

/** Validated settlement policy. */
export interface ResolvedSettlementConfig {
  readonly applyTo: 'top-level' | 'subagent' | 'all'
  readonly checkpoint: SettlementCheckpoint
  /** Ordered checkpoints one delegated chain advances through; absent means the single one. */
  readonly sequence: readonly SettlementCheckpoint[] | undefined
  readonly maxRuns: number
  readonly checkTimeoutMs: number
  readonly artifactDir: string | undefined
  readonly budget: SettlementBudgetConfig | undefined
  readonly continueAfterPass: boolean
}

/** What one check segment reported. */
export type SettlementCheckState = 'passed' | 'failed' | 'infrastructure' | 'not_executed'

/** One named part of a host check: the target behavior, normal behavior, or regression. */
export interface SettlementSegmentResult {
  readonly name: 'target' | 'normal' | 'regression'
  readonly state: SettlementCheckState
  readonly exit: number | null
  readonly seconds: number
  readonly summary: readonly string[]
}

/** One host check of one tree. */
export interface SettlementCheckResult {
  readonly checkpoint: string
  readonly treeDigest: string
  /** Wall-clock epoch milliseconds when the check started. */
  readonly at: number
  readonly seconds: number
  /** True when an identical tree had already been checked, so nothing ran. */
  readonly cached: boolean
  readonly state: SettlementCheckState
  readonly segments: readonly SettlementSegmentResult[]
  readonly detail?: string
  readonly patchSha256?: string
  readonly patchBytes?: number
  readonly patchPath?: string
  readonly logPath?: string
}

/** Requests and tokens one session reported, split by outcome. */
export interface SettlementUsage {
  readonly requests: number
  readonly responses: number
  readonly failedRequests: number
  readonly tokensFromResponses: number
  readonly tokensFromFailedRequests: number
  readonly failedUsageUnknown: boolean
  /** Chain-wide spend including the seeded first generation. */
  readonly spentTokens: number
  readonly spentRequests: number
  readonly spentMs: number
}

/** Why the host stopped the executor. */
export type SettlementHostStop =
  | 'checkpoint_verified'
  | 'token_budget_exhausted'
  | 'request_budget_exhausted'
  | 'time_budget_exhausted'
  | 'check_run_budget_exhausted'
  | 'executor_ended_unverified'

/** Everything the host settled for one session. */
export interface SettlementOutcome {
  readonly sessionId: string
  readonly checkpoint: SettlementCheckpoint
  readonly settled: boolean
  readonly verified: boolean
  readonly hostStopReason: SettlementHostStop
  readonly hostStopDetail?: string
  /** The session's own recorded end reason, kept separate from the host reason. */
  readonly modelStopReason?: string
  readonly modelStopDetail?: string
  /** Whether the site was verified at a runtime boundary or only after the session ended. */
  readonly verifiedAt?: 'runtime_boundary' | 'post_session'
  readonly checks: readonly SettlementCheckResult[]
  readonly runs: number
  readonly cacheHits: number
  readonly usage: SettlementUsage
  /** Full patch of the verified site against the session's starting tree. */
  readonly patchSha256?: string
  readonly patchBytes?: number
  readonly patchPath?: string
  readonly files: readonly SiteFile[]
  readonly ledgerPath?: string
}

/** Options one delegation attempt binds before its child's first step. */
export interface SettlementBindingOptions {
  readonly sessionId: string
  readonly checkpoint?: SettlementCheckpoint
  readonly maxRuns?: number
  readonly checkTimeoutMs?: number
  readonly artifactDir?: string
  readonly budget?: SettlementBudgetConfig
  readonly continueAfterPass?: boolean
  /** Short label recorded in the ledger, e.g. the logical task and attempt. */
  readonly label?: string
}

/** The pre-step payload fields the gate reads. */
interface PreStepPayload {
  readonly agent: Agent
  readonly messages: readonly UserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
  readonly modelSelection: Readonly<ModelSelection>
}

/** Prefix the host check prints for its own result line. */
const RESULT_PREFIX = 'HOST-CHECK-RESULT '
/** Probe files a host check writes inside the workspace and must remove. */
const PROBE_FILES = [
  'packages/happy-dom/test/host-cp1.test.ts',
  'packages/happy-dom/test/host-cp2.test.ts',
  'packages/happy-dom/test/host-normal.test.ts',
  'packages/happy-dom/test/host-acceptance.test.ts',
]
/** A completed shell result text that reports a still-unknown background job. */
const BACKGROUND_JOB = /started background job|background job [\w-]+/iu

interface Binding {
  readonly sessionId: string
  readonly checkpoint: SettlementCheckpoint
  readonly maxRuns: number
  readonly checkTimeoutMs: number
  readonly artifactDir: string | undefined
  readonly budget: SettlementBudgetConfig
  readonly continueAfterPass: boolean
  readonly label: string | undefined
  readonly startedMono: number
  readonly startedAt: number
  requests: number
  responses: number
  failedRequests: number
  tokens: number
  failedTokens: number
  failedUsageUnknown: boolean
  backgroundJobs: number
  baseline: FileSnapshot | undefined
  /** Digest of the tree the session started from. */
  baselineDigest: string | undefined
  cwd: string | undefined
  lastDigest: string | undefined
  checks: SettlementCheckResult[]
  runs: number
  cacheHits: number
  settled: boolean
  verified: boolean
  hostStopReason: SettlementHostStop | undefined
  hostStopDetail: string | undefined
  modelStopReason: string | undefined
  modelStopDetail: string | undefined
  verifiedAt: 'runtime_boundary' | 'post_session' | undefined
  patch: { sha256: string; bytes: number; path: string | undefined } | undefined
  files: readonly SiteFile[]
}

/** Channel the host uses to hand one check its output directory. */
export const SETTLEMENT_DIR_ENV = 'DSH_SETTLEMENT_DIR'
/** Channel carrying the tree digest the check must echo back. */
export const SETTLEMENT_DIGEST_ENV = 'DSH_SETTLEMENT_TREE_DIGEST'

/**
 * Apply documented defaults to the optional settlement policy.
 * @param config - settlement block from the Loader, when supplied.
 * @returns the policy the controller enforces.
 */
export function resolveSettlementConfig(config: DecisionSettlementConfig): ResolvedSettlementConfig {
  const id = config.checkpoint?.id?.trim()
  const command = config.checkpoint?.command?.trim()
  if (id === undefined || id === '') throw new Error('decision-routing: settlement.checkpoint.id must be a non-empty string')
  if (command === undefined || command === '') throw new Error('decision-routing: settlement.checkpoint.command must be a non-empty string')
  const maxRuns = config.maxRuns ?? 4
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new Error('decision-routing: settlement.maxRuns must be a positive integer')
  }
  const checkTimeoutMs = config.checkTimeoutMs ?? 300_000
  if (!Number.isInteger(checkTimeoutMs) || checkTimeoutMs < 1) {
    throw new Error('decision-routing: settlement.checkTimeoutMs must be a positive integer')
  }
  const applyTo = config.applyTo ?? 'top-level'
  if (applyTo !== 'top-level' && applyTo !== 'subagent' && applyTo !== 'all') {
    throw new Error('decision-routing: settlement.applyTo must be top-level, subagent, or all')
  }
  const budget = config.budget
  if (budget !== undefined) {
    for (const key of ['totalTokens', 'spentTokens', 'totalRequests', 'spentRequests', 'totalMs', 'spentMs'] as const) {
      const value = budget[key]
      if (value === undefined) continue
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`decision-routing: settlement.budget.${key} must be a non-negative integer`)
      }
    }
    if (budget.totalTokens !== undefined && (budget.spentTokens ?? 0) > budget.totalTokens) {
      throw new Error('decision-routing: settlement.budget.spentTokens cannot exceed totalTokens')
    }
  }
  return {
    applyTo,
    checkpoint: {
      id,
      command,
      ...config.checkpoint.label === undefined ? {} : { label: config.checkpoint.label },
    },
    sequence: config.sequence === undefined || config.sequence.length === 0
      ? undefined
      : config.sequence.map((entry, index) => {
        const entryId = entry.id?.trim()
        const entryCommand = entry.command?.trim()
        if (entryId === undefined || entryId === '' || entryCommand === undefined || entryCommand === '') {
          throw new Error(`decision-routing: settlement.sequence[${index}] needs a non-empty id and command`)
        }
        return {
          id: entryId,
          command: entryCommand,
          ...entry.label === undefined ? {} : { label: entry.label },
        }
      }),
    maxRuns,
    checkTimeoutMs,
    artifactDir: config.artifactDir === undefined || config.artifactDir === '' ? undefined : config.artifactDir,
    budget,
    continueAfterPass: config.continueAfterPass ?? false,
  }
}

/**
 * Owns checkpoint verification and budget enforcement for the sessions it is
 * bound to.
 *
 * One instance serves both entry points: a diagnostic top-level session binds
 * itself when it proposes its first step, and a delegated child is bound by the
 * delegation controller before its first step. Both use the same gate, the same
 * deduplication, and the same ledger.
 */
export class CheckpointSettlement {
  private readonly bindings = new Map<string, Binding>()
  private readonly explicit = new Set<string>()

  /**
   * @param ctx - host context carrying session events and agent waterfalls.
   * @param config - validated settlement policy; absent leaves the mechanism unmounted.
   */
  constructor(ctx: Context, private readonly config: ResolvedSettlementConfig | undefined) {
    if (config === undefined) return
    ctx.on('session/event', (session, event) => { this.observe(session, event) })
    ctx.on('agent/pre-step', (payload, next) => this.gate(payload, next))
  }

  /** Whether the mechanism is mounted at all. */
  get active(): boolean {
    return this.config !== undefined
  }

  /** Ordered checkpoints one delegated chain advances through, when configured. */
  get sequence(): readonly SettlementCheckpoint[] | undefined {
    return this.config?.sequence
  }

  /** The single configured checkpoint, when the policy names one. */
  get checkpoint(): SettlementCheckpoint | undefined {
    return this.config?.checkpoint
  }

  /**
   * Bind one session explicitly, before its first step.
   * @param options - session identity, checkpoint, and budget for this attempt.
   */
  bind(options: SettlementBindingOptions): void {
    if (this.config === undefined) return
    this.explicit.add(options.sessionId)
    this.binding(options)
  }

  /**
   * Read one session's settled outcome, if it settled during the run.
   * @param sessionId - child or top-level session id.
   * @returns the outcome, or undefined when the session never bound.
   */
  outcome(sessionId: string): SettlementOutcome | undefined {
    const binding = this.bindings.get(sessionId)
    return binding === undefined ? undefined : this.render(binding)
  }

  /**
   * Run the checkpoint once against a session's current tree after it ended.
   *
   * A post-session check can prove the final tree, but it cannot stand in for a
   * runtime boundary: the model ran to its own end without ever seeing the
   * result. The ledger keeps that distinction.
   * @param sessionId - session whose site is on disk.
   * @returns the outcome after the check, or undefined when the session never bound.
   */
  async verifyAfterSession(sessionId: string): Promise<SettlementOutcome | undefined> {
    const binding = this.bindings.get(sessionId)
    if (binding === undefined) return undefined
    if (binding.settled) return this.render(binding)
    const cwd = binding.cwd ?? process.cwd()
    const current = snapshot(cwd)
    if (binding.baseline === undefined) {
      binding.baseline = current
      binding.baselineDigest = treeDigest(current)
      binding.lastDigest = binding.baselineDigest
    }
    const digest = treeDigest(current)
    if (digest !== binding.lastDigest) {
      const result = await this.runCheck(binding, cwd, current, digest)
      if (result.state === 'passed') {
        binding.settled = true
        binding.verified = true
        binding.verifiedAt = 'post_session'
        binding.hostStopReason = 'checkpoint_verified'
        binding.hostStopDetail = 'verified after the session ended; the executor never saw this result'
        this.saveSite(binding, current, 'post_session')
      } else {
        binding.hostStopReason = 'executor_ended_unverified'
        binding.hostStopDetail = `post-session check ${result.state}`
      }
      this.writeLedger(binding)
    }
    return this.render(binding)
  }

  /**
   * Compact settlement facts for the Decision state.
   * @param sessionId - session whose ledger to project.
   * @returns the verified checkpoint, remaining budget, and how the attempt stopped.
   */
  state(sessionId: string): Record<string, unknown> | undefined {
    const binding = this.bindings.get(sessionId)
    if (binding === undefined) return undefined
    const usage = this.usage(binding)
    return {
      checkpoint: binding.checkpoint.id,
      verified: binding.verified,
      verifiedAt: binding.verifiedAt ?? 'not_verified',
      settled: binding.settled,
      hostStopReason: binding.hostStopReason ?? 'running',
      modelStopReason: binding.modelStopReason ?? 'unknown',
      checks: binding.checks.map(check => ({
        treeDigest: check.treeDigest.slice(0, 12),
        state: check.state,
        cached: check.cached,
        seconds: check.seconds,
        at: check.at,
      })),
      runs: binding.runs,
      cacheHits: binding.cacheHits,
      budget: {
        spentTokens: usage.spentTokens,
        totalTokens: binding.budget.totalTokens ?? 'uncapped',
        spentRequests: usage.spentRequests,
        totalRequests: binding.budget.totalRequests ?? 'uncapped',
        spentMs: usage.spentMs,
        totalMs: binding.budget.totalMs ?? 'uncapped',
      },
    }
  }

  // ------------------------------------------------------------------ gate

  /**
   * The step boundary gate: enforce the budget, verify the checkpoint when the
   * tree changed, and settle the attempt when it passes.
   */
  private async gate(payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> {
    const agent = payload.agent
    const session = agent.session
    const binding = this.bindingFor(agent)
    if (binding === undefined) return next()
    binding.cwd = binding.cwd ?? (session.header.cwd ?? process.cwd())
    if (binding.baseline === undefined) {
      // The starting tree is the reference for the site patch, and it is
      // already "checked" in the sense that no model edit exists yet: nothing
      // to verify before the executor has changed anything.
      binding.baseline = snapshot(binding.cwd)
      binding.baselineDigest = treeDigest(binding.baseline)
      binding.lastDigest = binding.baselineDigest
    }
    if (binding.settled) return { kind: 'reject' }

    const budgetStop = this.budgetStop(binding)
    if (budgetStop !== undefined) {
      this.stop(binding, budgetStop.reason, budgetStop.detail, 'runtime_boundary')
      return { kind: 'reject' }
    }

    const cwd = binding.cwd
    const current = snapshot(cwd)
    const digest = treeDigest(current)
    if (digest === binding.lastDigest) {
      // Nothing changed since the host last looked: reads, greps, and failed
      // edits do not buy a new check. Before the first edit there is nothing
      // to verify at all, so that step is not a cache hit either.
      if (digest === binding.baselineDigest) return next()
      binding.cacheHits += 1
      this.audit(binding, { kind: 'settlement/skipped-unchanged', treeDigest: digest })
      return next()
    }
    if (binding.backgroundJobs > 0) {
      // A shell result reported a background job the host cannot confirm ended;
      // a check now would read a tree that may still change.
      this.audit(binding, {
        kind: 'settlement/check-deferred', reason: 'background_job_unconfirmed',
        backgroundJobs: binding.backgroundJobs,
      })
      return next()
    }
    if (binding.runs >= binding.maxRuns) {
      this.stop(binding, 'check_run_budget_exhausted', `ran ${binding.runs} host check(s)`,
        'runtime_boundary', current)
      return { kind: 'reject' }
    }

    const result = await this.runCheck(binding, cwd, current, digest)
    if (result.state === 'passed') {
      binding.settled = true
      binding.verified = true
      binding.verifiedAt = 'runtime_boundary'
      binding.hostStopReason = 'checkpoint_verified'
      this.saveSite(binding, current, 'runtime_boundary')
      this.audit(binding, {
        kind: 'settlement/verified', checkpoint: binding.checkpoint.id,
        treeDigest: digest, patchSha256: binding.patch?.sha256,
        hostStopReason: 'checkpoint_verified', checks: binding.checks.length,
        runs: binding.runs, cacheHits: binding.cacheHits,
      })
      if (binding.continueAfterPass) {
        // Explicitly configured: record the verified checkpoint but let the
        // executor continue. This is not the measured condition of the round.
        binding.settled = false
        binding.lastDigest = digest
        return next()
      }
      return { kind: 'reject' }
    }
    return this.informFailure(binding, result, next)
  }

  /**
   * Tell the model why the checkpoint is not yet met, inside the step it was
   * about to dispatch. The message states the checkpoint boundary, so a known
   * out-of-scope failure is not mistaken for this checkpoint's work.
   */
  private informFailure(
    binding: Binding,
    result: SettlementCheckResult,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    if (result.state === 'infrastructure' || result.state === 'not_executed') {
      return this.withNote(next, [
        `[host settlement] checkpoint \`${binding.checkpoint.id}\` was NOT checked: the host check could not produce a result (${result.detail ?? result.state}).`,
        'This is a host-side failure, not a failure of your code. Do not change the workspace in response to it.',
        'If no further code change is needed, report what you changed and end the turn.',
      ].join('\n'))
    }
    const lines = result.segments.map((segment) => {
      const output = segment.summary.length === 0 ? '' : `: ${segment.summary.slice(-2).join(' | ')}`
      return `- ${segment.name}: ${segment.state}${output}`
    })
    return this.withNote(next, [
      `[host settlement] checkpoint \`${binding.checkpoint.id}\` did not pass.`,
      ...lines,
      `The checkpoint covers only: ${binding.checkpoint.label ?? binding.checkpoint.id} plus its necessary regression.`,
      'Failures outside that boundary are later work: do not start them, and do not change tests, the task, or the scoring.',
      'Fix only what this checkpoint requires, then continue.',
    ].join('\n'))
  }

  /** Insert one host note after the claimed batch and dispatch the step. */
  private async withNote(
    next: () => Promise<PreStepDecision>,
    text: string,
  ): Promise<PreStepDecision> {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const note = createUserMessage({
      source: { kind: 'decision-settlement' },
      content: [{ type: 'text', text }],
    })
    return { ...decision, messages: [...decision.messages, note] }
  }

  // ------------------------------------------------------------------ check

  /** Run one host check and record it. */
  private async runCheck(
    binding: Binding,
    cwd: string,
    current: FileSnapshot,
    digest: string,
  ): Promise<SettlementCheckResult> {
    const startedAt = Date.now()
    const startedMono = performance.now()
    const previous = binding.checks.findLast(check => check.treeDigest === digest)
    if (previous !== undefined) {
      // Same tree, same checkpoint: the host already knows the answer.
      binding.cacheHits += 1
      const cached: SettlementCheckResult = { ...previous, at: startedAt, seconds: 0, cached: true }
      binding.checks.push(cached)
      this.audit(binding, {
        kind: 'settlement/check-cached', checkpoint: binding.checkpoint.id,
        treeDigest: digest, state: previous.state,
      })
      return cached
    }
    const exported = this.exportSite(binding, current)
    const dir = this.checkDir(binding, binding.runs + 1)
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'check.log')
    let state: SettlementCheckState = 'not_executed'
    let segments: readonly SettlementSegmentResult[] = []
    let detail: string | undefined
    let patchSha256 = exported.sha256
    let treeDrift: string | undefined
    try {
      const { stdout, stderr } = await runCommand(binding.checkpoint.command, {
        cwd,
        timeout: binding.checkTimeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, [SETTLEMENT_DIR_ENV]: dir, [SETTLEMENT_DIGEST_ENV]: digest },
      })
      const log = `${stdout}${stderr}`
      writeFileSync(logPath, log, 'utf8')
      const parsed = parseCheckLine(log)
      if (parsed === undefined) {
        detail = `the check produced no ${RESULT_PREFIX.trim()} line`
        state = 'not_executed'
      } else {
        state = parsed.state
        segments = parsed.segments ?? []
        patchSha256 = parsed.patchSha256 ?? exported.sha256
        if (parsed.treeDigest !== digest) {
          treeDrift = `check read ${String(parsed.treeDigest).slice(0, 12)}, host saw ${digest.slice(0, 12)}`
          if (state === 'passed') state = 'infrastructure'
        }
        detail = parsed.detail ?? (treeDrift === undefined ? undefined : treeDrift)
      }
    } catch (error: unknown) {
      const record = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {}
      const log = `${typeof record['stdout'] === 'string' ? record['stdout'] : ''}${typeof record['stderr'] === 'string' ? record['stderr'] : ''}`
      if (log !== '') writeFileSync(logPath, log, 'utf8')
      const timedOut = record['killed'] === true || record['signal'] === 'SIGTERM'
      const parsed = parseCheckLine(log)
      if (parsed !== undefined) {
        state = parsed.state
        segments = parsed.segments ?? []
        patchSha256 = parsed.patchSha256 ?? exported.sha256
        detail = parsed.detail
      } else {
        state = 'not_executed'
        detail = timedOut
          ? `the check exceeded ${binding.checkTimeoutMs}ms`
          : lastLines(log, 4) || messageOf(error)
      }
    }
    // A crashed check can leave its probe file behind; the host removes it so
    // the next snapshot still describes the model's own tree.
    const cleaned = this.cleanProbes(cwd, binding.baseline)
    const seconds = Math.round((performance.now() - startedMono) / 10) / 100
    const result: SettlementCheckResult = {
      checkpoint: binding.checkpoint.id,
      treeDigest: digest,
      at: startedAt,
      seconds,
      cached: false,
      state,
      segments,
      ...detail === undefined ? {} : { detail },
      patchSha256,
      patchBytes: exported.bytes,
      ...exported.path === undefined ? {} : { patchPath: exported.path },
      logPath,
    }
    binding.checks.push(result)
    binding.runs += 1
    binding.lastDigest = digest
    binding.backgroundJobs = 0
    this.audit(binding, {
      kind: 'settlement/check', checkpoint: binding.checkpoint.id,
      treeDigest: digest, state, seconds,
      segments: segments.map(segment => ({ name: segment.name, state: segment.state, exit: segment.exit })),
      ...detail === undefined ? {} : { detail },
      patchSha256, ...treeDrift === undefined ? {} : { treeDrift },
      ...cleaned.length === 0 ? {} : { cleanedProbes: cleaned },
    })
    this.writeLedger(binding)
    return result
  }

  /** Export the current tree as a patch against the session's starting tree. */
  private exportSite(
    binding: Binding,
    current: FileSnapshot,
  ): { sha256: string; bytes: number; path: string | undefined } {
    const changes: SiteChange[] = changedSet(binding.baseline ?? current, current).map(change => ({
      path: change.path,
      before: change.before === undefined ? undefined : change.before.content.toString('utf8'),
      after: change.after === undefined ? undefined : change.after.content.toString('utf8'),
    }))
    const { patch, sha256 } = buildSitePatch(changes)
    binding.files = changes.map(change => describeFile(change.path, change.before, change.after))
    let path: string | undefined
    if (binding.artifactDir !== undefined) {
      try {
        mkdirSync(binding.artifactDir, { recursive: true })
        path = join(binding.artifactDir, `check-${binding.runs + 1}-tree.patch`)
        writeFileSync(path, patch)
      } catch { path = undefined }
    }
    return { sha256, bytes: Buffer.byteLength(patch), path }
  }

  // ------------------------------------------------------------------ settle

  /** Save the verified checkpoint and write its ledger. */
  private saveSite(
    binding: Binding,
    current: FileSnapshot,
    verifiedAt: 'runtime_boundary' | 'post_session',
  ): void {
    const exported = this.exportSite(binding, current)
    let path = exported.path
    if (binding.artifactDir !== undefined) {
      try {
        mkdirSync(binding.artifactDir, { recursive: true })
        path = join(binding.artifactDir, 'verified.patch')
        const changes: SiteChange[] = changedSet(binding.baseline ?? current, current).map(change => ({
          path: change.path,
          before: change.before === undefined ? undefined : change.before.content.toString('utf8'),
          after: change.after === undefined ? undefined : change.after.content.toString('utf8'),
        }))
        const patch = buildSitePatch(changes).patch
        writeFileSync(path, patch)
        writeFileSync(join(binding.artifactDir, 'verified.json'), JSON.stringify({
          sessionId: binding.sessionId,
          checkpoint: binding.checkpoint,
          verifiedAt,
          patchSha256: createHash('sha256').update(patch).digest('hex'),
          check: binding.checks.at(-1),
          files: binding.files,
          usage: this.usage(binding),
        }, null, 2))
      } catch { /* Archiving never changes execution. */ }
    }
    binding.patch = { sha256: exported.sha256, bytes: exported.bytes, path }
    this.writeLedger(binding)
  }

  /** Stop the executor for a host reason and archive the site it leaves. */
  private stop(
    binding: Binding,
    reason: SettlementHostStop,
    detail: string,
    verifiedAt: 'runtime_boundary' | 'post_session',
    current?: FileSnapshot,
  ): void {
    binding.settled = true
    binding.verified = false
    binding.hostStopReason = reason
    binding.hostStopDetail = detail
    const tree = current ?? (binding.cwd === undefined ? undefined : snapshot(binding.cwd))
    if (tree !== undefined) {
      const exported = this.exportSite(binding, tree)
      binding.patch = { sha256: exported.sha256, bytes: exported.bytes, path: exported.path }
    }
    binding.verifiedAt = verifiedAt
    this.audit(binding, {
      kind: 'settlement/stopped', reason, detail, checkpoint: binding.checkpoint.id,
      usage: this.usage(binding),
    })
    this.writeLedger(binding)
  }

  // ------------------------------------------------------------------ state

  /** Resolve the binding for one agent, creating a config-level one when it applies. */
  private bindingFor(agent: Agent): Binding | undefined {
    const config = this.config
    if (config === undefined) return undefined
    const session = agent.session
    const existing = this.bindings.get(session.id)
    if (existing !== undefined) return existing
    const origin = session.header.origin
    const matches = config.applyTo === 'all'
      || (config.applyTo === 'top-level' && origin !== 'subagent')
      || (config.applyTo === 'subagent' && origin === 'subagent')
    if (!matches) return undefined
    return this.binding({
      sessionId: session.id,
      checkpoint: config.checkpoint,
      maxRuns: config.maxRuns,
      checkTimeoutMs: config.checkTimeoutMs,
      ...config.artifactDir === undefined ? {} : { artifactDir: config.artifactDir },
      ...config.budget === undefined ? {} : { budget: config.budget },
      continueAfterPass: config.continueAfterPass,
      label: `session ${session.id}`,
    })
  }

  /** Create and register one binding. */
  private binding(options: SettlementBindingOptions): Binding {
    const config = this.config
    const binding: Binding = {
      sessionId: options.sessionId,
      checkpoint: options.checkpoint ?? config?.checkpoint ?? { id: 'unknown', command: 'true' },
      maxRuns: options.maxRuns ?? config?.maxRuns ?? 4,
      checkTimeoutMs: options.checkTimeoutMs ?? config?.checkTimeoutMs ?? 300_000,
      artifactDir: options.artifactDir ?? config?.artifactDir,
      budget: options.budget ?? config?.budget ?? {},
      continueAfterPass: options.continueAfterPass ?? config?.continueAfterPass ?? false,
      label: options.label,
      startedMono: performance.now(),
      startedAt: Date.now(),
      requests: 0, responses: 0, failedRequests: 0,
      tokens: 0, failedTokens: 0, failedUsageUnknown: false,
      backgroundJobs: 0,
      baseline: undefined,
      baselineDigest: undefined,
      cwd: undefined,
      lastDigest: undefined,
      checks: [],
      runs: 0,
      cacheHits: 0,
      settled: false,
      verified: false,
      hostStopReason: undefined,
      hostStopDetail: undefined,
      modelStopReason: undefined,
      modelStopDetail: undefined,
      verifiedAt: undefined,
      patch: undefined,
      files: [],
    }
    this.bindings.set(options.sessionId, binding)
    this.audit(binding, {
      kind: 'settlement/bind', checkpoint: binding.checkpoint.id,
      command: binding.checkpoint.command, maxRuns: binding.maxRuns,
      budget: binding.budget,
    })
    return binding
  }

  /** Count one session event toward the binding's usage and record its end reason. */
  private observe(session: Session, event: SessionEvent): void {
    const binding = this.bindings.get(session.id)
    if (binding === undefined) return
    switch (event.type) {
      case 'assistant/message': {
        binding.requests += 1
        binding.responses += 1
        const usage = event.data.usage
        if (usage !== undefined) {
          binding.tokens += usage.totalTokens ?? usage.inputTokens + usage.outputTokens
        }
        return
      }
      case 'assistant/attempt': {
        binding.requests += 1
        binding.failedRequests += 1
        const reported = attemptedUsage(event.data.stream)
        if (reported === undefined) binding.failedUsageUnknown = true
        else binding.failedTokens += reported
        return
      }
      case 'tool/result': {
        if (BACKGROUND_JOB.test(extractTextContent(event.data.message.content))) {
          binding.backgroundJobs += 1
        }
        return
      }
      case 'turn/end': {
        const reason = event.data.reason
        binding.modelStopReason = reason.kind
        binding.modelStopDetail = reason.kind === 'aborted'
          ? JSON.stringify(reason.reason)
          : reason.kind === 'error' ? reason.error.message : undefined
        if (!binding.settled) {
          binding.hostStopReason = 'executor_ended_unverified'
          binding.hostStopDetail = `session ended (${reason.kind}) before the host settled a checkpoint`
        }
        this.writeLedger(binding)
        return
      }
      default:
        return
    }
  }

  // ------------------------------------------------------------------ helpers

  /** Read the budget boundaries this step must respect. */
  private budgetStop(binding: Binding):
    | { readonly reason: SettlementHostStop; readonly detail: string }
    | undefined {
    const usage = this.usage(binding)
    const budget = binding.budget
    if (budget.totalTokens !== undefined && usage.spentTokens >= budget.totalTokens) {
      return {
        reason: 'token_budget_exhausted',
        detail: `${usage.spentTokens} of ${budget.totalTokens} tokens`,
      }
    }
    if (budget.totalRequests !== undefined && usage.spentRequests >= budget.totalRequests) {
      return {
        reason: 'request_budget_exhausted',
        detail: `${usage.spentRequests} of ${budget.totalRequests} requests`,
      }
    }
    if (budget.totalMs !== undefined && usage.spentMs >= budget.totalMs) {
      return {
        reason: 'time_budget_exhausted',
        detail: `${usage.spentMs}ms of ${budget.totalMs}ms`,
      }
    }
    return undefined
  }

  /** Chain-wide usage: the seeded first generation plus this session. */
  private usage(binding: Binding): SettlementUsage {
    return {
      requests: binding.requests,
      responses: binding.responses,
      failedRequests: binding.failedRequests,
      tokensFromResponses: binding.tokens,
      tokensFromFailedRequests: binding.failedTokens,
      failedUsageUnknown: binding.failedUsageUnknown,
      spentTokens: (binding.budget.spentTokens ?? 0) + binding.tokens + binding.failedTokens,
      spentRequests: (binding.budget.spentRequests ?? 0) + binding.requests,
      spentMs: (binding.budget.spentMs ?? 0) + Math.round(performance.now() - binding.startedMono),
    }
  }

  /** Render one binding's settled outcome. */
  private render(binding: Binding): SettlementOutcome {
    return {
      sessionId: binding.sessionId,
      checkpoint: binding.checkpoint,
      settled: binding.settled,
      verified: binding.verified,
      hostStopReason: binding.hostStopReason ?? 'executor_ended_unverified',
      ...binding.hostStopDetail === undefined ? {} : { hostStopDetail: binding.hostStopDetail },
      ...binding.modelStopReason === undefined ? {} : { modelStopReason: binding.modelStopReason },
      ...binding.modelStopDetail === undefined ? {} : { modelStopDetail: binding.modelStopDetail },
      ...binding.verifiedAt === undefined ? {} : { verifiedAt: binding.verifiedAt },
      checks: binding.checks,
      runs: binding.runs,
      cacheHits: binding.cacheHits,
      usage: this.usage(binding),
      ...binding.patch === undefined ? {} : {
        patchSha256: binding.patch.sha256,
        patchBytes: binding.patch.bytes,
        ...binding.patch.path === undefined ? {} : { patchPath: binding.patch.path },
      },
      files: binding.files,
      ...binding.artifactDir === undefined ? {} : { ledgerPath: join(binding.artifactDir, 'settlement-ledger.json') },
    }
  }

  /** Directory one check writes its own log into. */
  private checkDir(binding: Binding, attempt: number): string {
    const root = binding.artifactDir ?? join(tmpdir(), 'dsh-settlement', binding.sessionId)
    return join(root, 'checks', `run-${attempt}-${binding.checkpoint.id}`)
  }

  /** Remove probe files a crashed check left in the tree. */
  private cleanProbes(cwd: string, baseline: FileSnapshot | undefined): string[] {
    const removed: string[] = []
    for (const path of PROBE_FILES) {
      const full = resolve(cwd, path)
      const relativePath = relative(cwd, full)
      if (relativePath.startsWith('..')) continue
      if (baseline?.has(path) === true) continue
      try {
        rmSync(full, { force: true })
        removed.push(path)
      } catch { /* A probe left behind only costs one extra check. */ }
    }
    return removed
  }

  /** Write one ledger snapshot atomically. */
  private writeLedger(binding: Binding): void {
    if (binding.artifactDir === undefined) return
    try {
      mkdirSync(binding.artifactDir, { recursive: true })
      const target = join(binding.artifactDir, 'settlement-ledger.json')
      const temporary = `${target}.${randomUUID()}.tmp`
      writeFileSync(temporary, JSON.stringify({
        ...this.render(binding),
        label: binding.label ?? null,
        cwd: binding.cwd ?? null,
        budget: binding.budget,
        checks: binding.checks,
      }, null, 2))
      renameSync(temporary, target)
    } catch { /* The ledger never changes execution. */ }
  }

  /** Append one JSONL audit record for a binding. */
  private audit(binding: Binding, record: Record<string, unknown>): void {
    if (binding.artifactDir === undefined) return
    try {
      mkdirSync(binding.artifactDir, { recursive: true })
      appendFileSync(join(binding.artifactDir, 'settlement.jsonl'), `${JSON.stringify({
        time: Date.now(), sessionId: binding.sessionId, ...record,
      })}\n`)
    } catch { /* Audit never changes execution. */ }
  }
}

/** One parsed host check result line. */
interface ParsedCheck {
  readonly state: SettlementCheckState
  readonly segments?: readonly SettlementSegmentResult[]
  readonly detail?: string
  readonly treeDigest?: string
  readonly patchSha256?: string
}

/** Parse the last host check result line, tolerating partial or hostile output. */
export function parseCheckLine(log: string): ParsedCheck | undefined {
  const line = log.split(/\r?\n/).reverse().find(value => value.trimStart().startsWith(RESULT_PREFIX))
  if (line === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(line.trimStart().slice(RESULT_PREFIX.length))
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const state = record['state']
  if (state !== 'passed' && state !== 'failed' && state !== 'infrastructure' && state !== 'not_executed') {
    return undefined
  }
  const segments: SettlementSegmentResult[] = []
  if (Array.isArray(record['segments'])) {
    for (const entry of record['segments'] as unknown[]) {
      if (entry === null || typeof entry !== 'object') continue
      const segment = entry as Record<string, unknown>
      const name = segment['name']
      const segmentState = segment['state']
      if (name !== 'target' && name !== 'normal' && name !== 'regression') continue
      if (segmentState !== 'passed' && segmentState !== 'failed'
        && segmentState !== 'infrastructure' && segmentState !== 'not_executed') continue
      segments.push({
        name,
        state: segmentState,
        exit: typeof segment['exit'] === 'number' ? segment['exit'] : null,
        seconds: typeof segment['seconds'] === 'number' ? segment['seconds'] : 0,
        summary: Array.isArray(segment['summary'])
          ? (segment['summary'] as unknown[]).filter((line): line is string => typeof line === 'string').slice(-8)
          : [],
      })
    }
  }
  return {
    state,
    segments,
    ...typeof record['detail'] === 'string' ? { detail: record['detail'] } : {},
    ...typeof record['treeDigest'] === 'string' ? { treeDigest: record['treeDigest'] } : {},
    ...typeof record['patchSha256'] === 'string' ? { patchSha256: record['patchSha256'] } : {},
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'decision-settlement': { kind: 'decision-settlement' }
  }
}

/** Total tokens a failed attempt's stream reported, or `undefined` when none was reported. */
function attemptedUsage(stream: readonly {
  type?: string
  chunk?: { type?: string; usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number } }
}[]): number | undefined {
  let total: number | undefined
  for (const record of stream) {
    if (record.type !== 'chunk' || record.chunk?.type !== 'usage') continue
    const usage = record.chunk.usage
    if (usage === undefined) continue
    total = (total ?? 0) + (usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
  }
  return total
}

/** Last non-empty lines of one log. */
function lastLines(text: string, count: number): string {
  return text.split(/\r?\n/).filter(line => line.trim() !== '').slice(-count).join('\n').slice(0, 600)
}

/** Render any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
