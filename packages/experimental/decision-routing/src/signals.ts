/**
 * Structured, bounded evidence derived from one Session's durable events.
 *
 * The tracker reads only typed event fields and extracts whitelisted facts:
 * tool names and statuses, changed paths, command categories, test counts,
 * repeated error identities, the latest todo plan, and the last assistant
 * claim. The routing state keeps tool metadata. An opt-in handover consumer
 * can separately read bounded excerpts of current-turn tool results.
 *
 * @module @deepseek-ai/dsh-decision-routing/signals
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { boundHandoffText } from './handoff.ts'
import { toolOperation, toolPaths, workspaceRelative } from './tool-meta.ts'
import type { TrajectoryRecord } from './context-chunker.ts'

export { workspaceRelative } from './tool-meta.ts'

/** One tool invocation paired with its result. */
export interface ToolOutcome {
  /** Tool name. */
  readonly tool: string
  /** Whether the tool result carried an error. */
  readonly ok: boolean
  /** Durable error code when the tool failed. */
  readonly errorCode?: string
  /** Whitelisted category of a shell command; never the command text. */
  readonly commandClass?: 'test' | 'build' | 'install' | 'git' | 'other'
  /** First target path of the call; never file content. */
  readonly path?: string
  /** Every target path the call declared, in argument order. */
  readonly paths?: readonly string[]
  /** Structured subcommand the call declared, never an inferred operation. */
  readonly operation?: string
  /** Test counts parsed from the result text. */
  readonly tests?: { readonly passed: number; readonly failed: number }
}

/** One tool batch (all results claimed by the same step). */
export interface ToolBatch {
  readonly step: number
  readonly outcomes: readonly ToolOutcome[]
}

/** One todo item the Agent declared. */
export interface PlanItem {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

/** Facts observed for one Session. */
export interface SessionSignals {
  turn: number
  step: number
  batches: ToolBatch[]
  changedFiles: string[]
  plan: PlanItem[]
  /** Step whose tool batch last wrote the plan; 0 when no plan was written. */
  planStep: number
  lastAssistant: string
  /**
   * Reasoning text of the newest assistant response, exactly as the response
   * carried it; an empty string means that response carried none. Bounding the
   * value is the state builder's job, so this record never replaces a transcript
   * with a summary.
   */
  lastReasoning: string
  /** Step whose assistant text last replaced the claim; 0 when none exists. */
  claimStep: number
  lastTestOutcome: ToolOutcome | undefined
  /** Most recent error outcome, for consecutive-error detection. */
  lastError: { readonly tool: string; readonly code: string } | undefined
  /** Consecutive errors with the same tool and code. */
  repeatedErrors: number
}

/** One bounded result excerpt and its source in the current parent turn. */
export interface TaskEvidence {
  readonly seq: number
  readonly tool: string
  readonly paths: readonly string[]
  readonly excerpt: string
}

/** A tool call's whitelisted facts, held until its result arrives. */
interface PendingCall {
  readonly seq: number
  readonly tool: string
  readonly paths: readonly string[]
  readonly operation?: string
  readonly commandClass?: ToolOutcome['commandClass']
  /** Whether this call can change file contents; reads never count as changes. */
  readonly mutates?: boolean
}

/** Tool names whose call can change a file's content. */
const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const EVIDENCE_READ_TOOLS = new Set(['read', 'grep', 'glob'])

/** Current-turn observations captured before the configured chunker runs. */
export interface ContextTrajectory {
  readonly cutSeq: number
  readonly userMessages: readonly string[]
  readonly records: readonly TrajectoryRecord[]
  readonly omittedRecords: number
}

interface RecordedTrajectory {
  readonly userMessages: string[]
  readonly records: { readonly record: TrajectoryRecord; readonly bytes: number }[]
  bytes: number
  omittedRecords: number
}

/**
 * Whether one tool call can change file contents. The host-triggered execution
 * routing uses the same set as evidence tracking, so a call it would never
 * attribute to a change cannot trigger a handoff.
 * @param name - registered tool name from a model tool call.
 * @returns whether the call can write the workspace.
 */
export function isMutatingTool(name: string): boolean {
  return MUTATING_TOOLS.has(name)
}

/** Create an empty signal record. */
function emptySignals(): SessionSignals {
  return {
    turn: 0,
    step: 0,
    batches: [],
    changedFiles: [],
    plan: [],
    planStep: 0,
    lastAssistant: '',
    lastReasoning: '',
    claimStep: 0,
    lastTestOutcome: undefined,
    lastError: undefined,
    repeatedErrors: 0,
  }
}

/** Parse a tool-call argument object without exposing it to the Decision. */
function argumentObject(argumentsText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsText)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Workspace-relative POSIX path for one Session's decision evidence, bounded in length.
 * @param session - Session whose workspace root resolves the path.
 * @param path - absolute or already relative path from a tool call or result.
 * @returns the bounded POSIX path used in Decision input and scope checks.
 */
export function workspaceRelativePath(session: Session, path: string): string {
  return workspaceRelative(session.header.cwd, path)
}

/** Classify a shell command without retaining its text. */
function commandClassOf(tool: string, args: Record<string, unknown> | undefined): ToolOutcome['commandClass'] {
  if (args === undefined) return undefined
  if (!['bash', 'pwsh', 'shell', 'sh'].includes(tool)) return undefined
  const command = args['command']
  if (typeof command !== 'string') return undefined
  // oxlint-disable-next-line @stylistic/max-len -- Keep the full command boundary in one expression.
  const testCommand = /(?:^|[\s;&|])(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|vitest|jest|pytest|python\s+-m\s+unittest)\b/
  if (testCommand.test(command)) {
    return 'test'
  }
  if (/(?:^|[\s;&|])(?:npm|pnpm|yarn)\s+(?:run\s+)?build\b|tsc\b|vite\s+build\b/.test(command)) return 'build'
  if (/(?:^|[\s;&|])(?:npm|pnpm|yarn)\s+(?:add|install|i)\b|pip\s+install\b/.test(command)) return 'install'
  if (/(?:^|[\s;&|])git\b/.test(command)) return 'git'
  return 'other'
}

/** Parse common test-runner summaries into pass/fail counts. */
function testCounts(text: string): ToolOutcome['tests'] {
  const passPatterns = [
    /^# pass (\d+)$/m,
    /(\d+)\s+passing\b/i,
    /Tests:\s+(\d+) passed\b/i,
    /Tests\s+(\d+) passed/i,
  ]
  const failPatterns = [
    /^# fail (\d+)$/m,
    /(\d+)\s+failing\b/i,
    /Tests:\s+\d+ passed,\s+(\d+) failed\b/i,
    /Tests\s+\d+ passed \|\s+(\d+) failed/i,
  ]
  let passed: number | undefined
  let failed: number | undefined
  for (const pattern of passPatterns) {
    const match = pattern.exec(text)
    if (match?.[1] !== undefined) { passed = Number(match[1]); break }
  }
  for (const pattern of failPatterns) {
    const match = pattern.exec(text)
    if (match?.[1] !== undefined) { failed = Number(match[1]); break }
  }
  if (passed === undefined && failed === undefined) return pytestCounts(text)
  return { passed: passed ?? 0, failed: failed ?? 0 }
}

/**
 * Parse a pytest summary line such as `3 failed, 20 passed in 1.24s`. Python
 * projects are a large part of the evaluated work, and their runner reports
 * counts only in this trailing form.
 */
function pytestCounts(text: string): ToolOutcome['tests'] {
  const lines = text.trimEnd().split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0 && index >= lines.length - 6; index -= 1) {
    const line = lines[index]
    if (line === undefined || !/\bin \d+(?:\.\d+)?s\b/.test(line)) continue
    if (!/\d+ (?:passed|failed|errors?)\b/.test(line)) continue
    const counts = new Map<string, number>()
    for (const match of line.matchAll(/(\d+) (passed|failed|errors?)/g)) {
      const label = match[2]
      if (label === undefined) continue
      counts.set(label, Number(match[1]))
    }
    const failed = (counts.get('failed') ?? 0) + (counts.get('error') ?? 0) + (counts.get('errors') ?? 0)
    const passed = counts.get('passed') ?? 0
    if (passed === 0 && failed === 0) continue
    return { passed, failed }
  }
  return undefined
}

/** Read the textual content of a tool result without retaining it. */
function resultText(content: readonly ContentBlock[]): string {
  return extractTextContent(content)
}

/**
 * Tracks current-turn routing facts and opt-in tool evidence from committed
 * events. Evidence for a child handover is stored apart from routing signals.
 */
export class SessionSignalTracker {
  private readonly bySession = new WeakMap<Session, SessionSignals>()
  private readonly calls = new WeakMap<Session, Map<string, PendingCall>>()
  private readonly evidence = new WeakMap<Session, readonly TaskEvidence[]>()
  private readonly trajectories = new WeakMap<Session, RecordedTrajectory>()

  /**
   * @param evidenceLimits - opt-in bounds for retained tool excerpts.
   * @param trajectoryBytes - opt-in byte allowance for unchunked observations.
   */
  constructor(
    private readonly evidenceLimits?: { readonly maxCandidates: number; readonly perToolChars: number },
    private readonly trajectoryBytes?: number,
  ) {}

  /**
   * Read the current facts for one Session.
   * @param session - Session whose facts to read.
   * @returns the current facts, creating an empty record on first use.
   */
  of(session: Session): SessionSignals {
    let signals = this.bySession.get(session)
    if (signals === undefined) {
      signals = emptySignals()
      this.bySession.set(session, signals)
    }
    return signals
  }

  /**
   * Drop one Session's facts when its Agent is disposed.
   * @param session - Session whose facts to drop.
   */
  forget(session: Session): void {
    this.bySession.delete(session)
    this.calls.delete(session)
    this.evidence.delete(session)
    this.trajectories.delete(session)
  }

  /**
   * Read the retained excerpts for the current turn.
   * @param session - Session that produced the tool results.
   * @returns bounded, deduplicated evidence, newest first.
   */
  taskEvidence(session: Session): readonly TaskEvidence[] {
    return this.evidence.get(session) ?? []
  }

  /**
   * Freeze inputs at the current dispatch cut without rereading historical events.
   * @param session - parent that produced the observations.
   * @returns current-turn records and messages detached from future appends.
   */
  contextTrajectory(session: Session): ContextTrajectory {
    const trace = this.trajectories.get(session)
    return {
      cutSeq: Number(session.seq) - 1,
      userMessages: [...trace?.userMessages ?? []],
      records: trace?.records.map(entry => entry.record) ?? [],
      omittedRecords: trace?.omittedRecords ?? 0,
    }
  }

  /**
   * Observe one durable Session event.
   * @param session - Session that published the event.
   * @param event - the durable event to fold.
   */
  observe(session: Session, event: SessionEvent): void {
    const signals = this.of(session)
    // The todo tool declares its own ignorable event outside the core map.
    if ((event.type as string) === 'todo/write') {
      const todos = (event.data as { todos?: readonly { content: string; status: string }[] }).todos
      signals.plan = (todos ?? []).slice(0, 8).map(todo => ({
        content: todo.content.slice(0, 160),
        status: todo.status === 'in_progress' || todo.status === 'completed' ? todo.status : 'pending',
      }))
      signals.planStep = signals.step
      return
    }
    switch (event.type) {
      case 'turn/start':
        signals.turn = event.data.turn
        signals.step = 0
        signals.batches = []
        signals.plan = []
        signals.planStep = 0
        signals.lastAssistant = ''
        signals.lastReasoning = ''
        signals.claimStep = 0
        this.calls.set(session, new Map())
        this.evidence.delete(session)
        if (this.trajectoryBytes !== undefined && session.header.origin !== 'subagent') {
          this.trajectories.set(session, { userMessages: [], records: [], bytes: 0, omittedRecords: 0 })
        }
        return
      case 'user/message': {
        const trace = this.trajectories.get(session)
        if (trace !== undefined && event.surfaceOp === 'append' && event.data.source.kind === 'user') {
          const text = resultText(event.data.content)
          if (text.trim() !== '') trace.userMessages.push(text)
        }
        return
      }
      case 'step/start':
        signals.step = event.data.step
        return
      case 'assistant/message': {
        const text = extractTextContent(event.data.message.content)
        if (event.surfaceOp === 'append' && event.data.interrupted !== true) {
          this.recordTrajectory(session, { kind: 'assistant', seq: event.seq, text })
        }
        if (text.trim() !== '') {
          signals.lastAssistant = text.slice(0, 480)
          signals.claimStep = signals.step
        }
        const reasoning = event.data.message.content
          .flatMap(block => block.type === 'reasoning' ? [block.text] : [])
          .join('\n')
        // The newest response replaces the previous one even when it carries no
        // reasoning: the state must not present an older turn's plan as this
        // batch's reasoning.
        signals.lastReasoning = reasoning.trim() === '' ? '' : reasoning
        return
      }
      case 'tool/call':
        this.observeToolCall(session, signals, event)
        return
      case 'tool/result':
        this.observeToolResult(session, signals, event)
        return
      default:
        return
    }
  }

  private observeToolCall(
    session: Session,
    signals: SessionSignals,
    event: Extract<SessionEvent, { type: 'tool/call' }>,
  ): void {
    void signals
    const args = argumentObject(event.data.arguments)
    const paths = toolPaths(session.header.cwd, event.data.name, args)
    const operation = toolOperation(event.data.name, args)
    const commandClass = commandClassOf(event.data.name, args)
    const mutates = isMutatingTool(event.data.name)
      && !(event.data.name === 'str_replace_editor' && args?.['command'] === 'view')
    let calls = this.calls.get(session)
    if (calls === undefined) {
      calls = new Map()
      this.calls.set(session, calls)
    }
    calls.set(event.data.callId, {
      seq: event.seq,
      tool: event.data.name,
      paths,
      ...operation === undefined ? {} : { operation },
      ...commandClass === undefined ? {} : { commandClass },
      mutates,
    })
  }

  private observeToolResult(
    session: Session,
    signals: SessionSignals,
    event: Extract<SessionEvent, { type: 'tool/result' }>,
  ): void {
    // A compacted result is history, not this run's newest evidence.
    if (event.surfaceOp !== 'append') return
    const message = event.data.message
    const pending = this.calls.get(session)?.get(message.toolCallId)
    const text = resultText(message.content)
    const tests = testCounts(text)
    const firstPath = pending?.paths[0]
    const outcome: ToolOutcome = {
      tool: pending?.tool ?? 'unknown',
      ok: message.isError !== true,
      ...event.data.error === undefined ? {} : { errorCode: event.data.error.code.slice(0, 64) },
      ...pending?.commandClass === undefined ? {} : { commandClass: pending.commandClass },
      ...pending === undefined ? {} : { paths: pending.paths },
      ...firstPath === undefined ? {} : { path: firstPath },
      ...pending?.operation === undefined ? {} : { operation: pending.operation },
      ...tests === undefined ? {} : { tests },
    }
    if (pending !== undefined && outcome.ok) this.retainEvidence(session, event.seq, pending, text)
    if (pending !== undefined) this.recordToolTrajectory(session, event, pending, text, outcome)
    const batch = signals.batches.find(entry => entry.step === event.data.step)
    if (batch === undefined) {
      signals.batches.push({ step: event.data.step, outcomes: [outcome] })
    } else {
      signals.batches = signals.batches.map(entry => entry.step === event.data.step
        ? { step: entry.step, outcomes: [...entry.outcomes, outcome] }
        : entry)
    }
    if (outcome.path !== undefined && pending?.mutates === true && !signals.changedFiles.includes(outcome.path)) {
      signals.changedFiles = [...signals.changedFiles.slice(-11), outcome.path]
    }
    if (outcome.tests !== undefined) signals.lastTestOutcome = outcome
    if (outcome.ok) {
      signals.repeatedErrors = 0
      signals.lastError = undefined
    } else {
      const code = outcome.errorCode ?? `${outcome.tool}:error`
      signals.repeatedErrors = signals.lastError?.tool === outcome.tool
        && signals.lastError.code === code
        ? signals.repeatedErrors + 1
        : 1
      signals.lastError = { tool: outcome.tool, code }
    }
  }

  private retainEvidence(session: Session, seq: number, call: PendingCall, text: string): void {
    const limits = this.evidenceLimits
    if (limits === undefined || session.header.origin === 'subagent') return
    if (!EVIDENCE_READ_TOOLS.has(call.tool) && call.commandClass !== 'test') return
    const excerpt = boundHandoffText(text.trim(), limits.perToolChars).text
    if (excerpt === '' || excerpt.length > limits.perToolChars) return
    const previous = this.taskEvidence(session).filter(item =>
      item.tool !== call.tool || item.paths.join('\u0000') !== call.paths.join('\u0000') || item.excerpt !== excerpt)
    this.evidence.set(session, [{ seq, tool: call.tool, paths: call.paths, excerpt }, ...previous].slice(0, limits.maxCandidates))
  }

  private recordToolTrajectory(
    session: Session, event: Extract<SessionEvent, { type: 'tool/result' }>, call: PendingCall, text: string, outcome: ToolOutcome,
  ): void {
    if (this.trajectoryBytes === undefined) return
    const isTest = call.commandClass === 'test'
    if (!EVIDENCE_READ_TOOLS.has(call.tool) && !isTest) return
    const meta = event.data.meta
    const shell = meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? meta : undefined
    const exitCode = shell?.['exitCode']
    const failedTest = isTest && event.data.error === undefined
      && (typeof exitCode === 'number' && exitCode !== 0 || (outcome.tests?.failed ?? 0) > 0
        || /\[exit code: [1-9]\d*\]/u.test(text))
    if (isTest && (shell?.['timedOut'] === true || shell?.['aborted'] === true
      || shell?.['kind'] === 'background' || shell?.['kind'] === 'promoted')) return
    if (!outcome.ok && !failedTest) return
    this.recordTrajectory(session, {
      kind: 'tool_result', seq: event.seq, callSeq: call.seq, tool: call.tool, paths: call.paths,
      outcome: failedTest ? 'test_failed' : 'success', text: text.trim(),
    })
  }

  private recordTrajectory(session: Session, record: TrajectoryRecord): void {
    const trace = this.trajectories.get(session)
    const limit = this.trajectoryBytes
    if (trace === undefined || limit === undefined || record.text.trim() === '') return
    const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8') + 1
    if (bytes > limit) {
      trace.omittedRecords += 1
      return
    }
    while (trace.bytes + bytes > limit) {
      const oldest = trace.records.shift()
      if (oldest === undefined) break
      trace.bytes -= oldest.bytes
      trace.omittedRecords += 1
    }
    trace.records.push({ record, bytes })
    trace.bytes += bytes
  }
}
