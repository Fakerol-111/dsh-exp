/** Host-side execution of one work-intent segment selected by Decision. */

import { exec } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { createDeveloperMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedDelegationConfig } from './config.ts'
import type { DecisionCandidateConfig, DecisionDelegationOutcome, DecisionIntentClarity } from './types.ts'
import type { SessionSignals } from './signals.ts'

const runCommand = promisify(exec)
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'])
const IGNORED_SUFFIXES = ['.pyc', '.pyo']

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

type FileSnapshot = ReadonlyMap<string, FileState>

/** Declared segment text and the host-executed acceptance command. */
export interface WorkIntent {
  readonly text: string
  readonly acceptance: string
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

  constructor(private readonly ctx: Context, private readonly config: ResolvedDelegationConfig) {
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
  ): Promise<DecisionDelegationOutcome & { readonly notice?: string }> {
    const session = agent.session
    const intent = parseWorkIntent(intentText)
    if (intent === undefined) return this.blocked(option, 'work_intent_or_acceptance_missing')
    if ((this.budgets.get(session) ?? 0) >= this.config.maxPerTask) return this.blocked(option, 'delegation_budget_exhausted')
    const runtime = this.subagents()
    if (runtime === undefined) return this.blocked(option, 'subagent_runtime_unavailable')

    const cwd = resolve(session.header.cwd ?? process.cwd())
    const before = snapshot(cwd)
    const childController = new AbortController()
    const started = performance.now()
    const runId = randomUUID()
    const brief = buildBrief(intent, cwd, changedFiles)
    this.budgets.set(session, (this.budgets.get(session) ?? 0) + 1)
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
    try {
      activation = await runtime.startActivation({
        provider: this.config.provider,
        label: 'decision-work-segment',
        childId,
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
      stopWatching?.()
      this.budgets.set(session, Math.max(0, (this.budgets.get(session) ?? 1) - 1))
      this.audit({ kind: 'delegation/blocked', decisionId, turn, step, candidateId: option.candidate.id, reason: messageOf(error) })
      return this.blocked(option, 'delegation_start_failed')
    }

    this.audit({ kind: 'delegation/start', decisionId, turn, step, candidateId: option.candidate.id, runId, parentAgentId: agent.id, parentSessionId: session.id, childSessionId: activation.childId, ...intentClarity === undefined ? {} : { intentClarity } })
    let timeout: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const interrupt = new Promise<'timeout' | 'cancelled'>((resolveInterrupt) => {
      timeout = setTimeout(() => { resolveInterrupt('timeout') }, this.config.timeoutMs)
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
        ...argumentStop === undefined ? [] : [argumentStop.promise.then(reason => ({ kind: reason }))],
      ])
      if (settled.kind === 'result') result = settled.value
      else if (settled.kind === 'error') failure = messageOf(settled.error)
      else failure = settled.kind === 'timeout' ? '小模型执行超时'
        : settled.kind === 'tool_argument_errors' ? 'tool_argument_error_limit: repeated schema-rejected tool calls'
          : '父请求已取消'
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      stopWatching?.()
    }

    if (failure !== undefined || result?.stopReason !== 'completed') {
      try { await activation.dispose() } catch (error: unknown) { failure = `${failure ?? result?.stopReason}: ${messageOf(error)}` }
    }
    const after = snapshot(cwd)
    const changes = changedSet(before, after)
    let acceptanceOutput = failure ?? result?.diagnostic ?? `子 Agent 结束状态：${result?.stopReason ?? 'unknown'}`
    let passed = false
    let acceptanceAttempted = false
    if (failure === undefined && result?.stopReason === 'completed') {
      acceptanceAttempted = true
      const acceptance = await runAcceptance(intent.acceptance, cwd, this.config.acceptanceTimeoutMs)
      passed = acceptance.passed
      acceptanceOutput = acceptance.output
    }
    if (!passed) rollback(cwd, before, changes)

    const elapsedMs = Math.max(0, Math.round(performance.now() - started))
    const files = changes.map(change => change.path)
    const message = passed
      ? completionMessage(intent.acceptance, changes, result?.output ?? [])
      : failureMessage(intent.acceptance, changes, acceptanceOutput, acceptanceAttempted)
    if (deliver === 'notice' && !this.disposedAgents.has(agent)) {
      this.queueNotice(session, {
        turn,
        step,
        agent,
        message: createDeveloperMessage({ source: { kind: 'decision-delegation' }, content: [{ type: 'text', text: message }] }),
      })
    }
    this.audit({ kind: passed ? 'delegation/completed' : 'delegation/failed', decisionId, turn, step, candidateId: option.candidate.id, runId, waitMs: elapsedMs, files, acceptance: passed, acceptanceAttempted, ...failure === undefined ? {} : { failure } })
    return {
      status: 'completed', candidateId: option.candidate.id,
      provider: option.candidate.provider, model: option.candidate.model, waitMs: elapsedMs,
      ...passed ? {} : { reason: 'delegated_segment_failed' },
      ...deliver === 'inline' ? { notice: message } : {},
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

function failureMessage(command: string, changes: readonly { path: string }[], output: string, attempted: boolean): string {
  const paths = changes.map(change => change.path).join(', ') || '<无>'
  return [
    `你声明的那段工作没有做成，已回滚本次改动（${paths}）。`,
    `验收：${command} → ${attempted ? '未通过' : '未执行'} + ${output.slice(-800) || '<无输出>'}`,
    '现在由你自己来完成这段工作。',
  ].join('\n')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
