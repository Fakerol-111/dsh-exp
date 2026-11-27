/**
 * Deterministic site capture for one failed execution attempt, and the
 * recovery pack a replacement child session starts from.
 *
 * Nothing here calls a model: the pack is folded from host-observed facts
 * (the workspace diff the host took itself, the child's committed Session
 * events, and the host-run acceptance result). The previous attempt's prose is
 * not forwarded — only a short bounded excerpt — and hidden reasoning never is.
 *
 * @module @deepseek-ai/dsh-decision-routing/recovery
 */

import { createHash } from 'node:crypto'
import type { AssistantStreamRecord, ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * Token and request accounting one attempt reported through its Session.
 *
 * A request that ended without an assistant message is still a request: the
 * provider may have billed it. Those are counted separately and their usage is
 * `undefined` when the provider reported none — never folded into zero, because
 * a missing figure is not a measured zero.
 */
export interface AttemptUsage {
  /** Model requests this attempt sent, one per committed step. */
  readonly requests: number
  /** Requests that produced an assistant message. */
  readonly responses: number
  /** Requests that settled without a message (malformed output, stream error). */
  readonly failedRequests: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  /** Tokens of the successful responses. */
  readonly totalTokens: number
  /** Tokens the provider reported for failed requests; `undefined` when none was reported. */
  readonly failedTokens?: number
  /** True when at least one failed request reported no usage. */
  readonly failedUsageUnknown: boolean
}

/** One tool invocation as the host observed it, not as the child described it. */
export interface AttemptToolRecord {
  readonly name: string
  readonly status: 'ok' | 'error' | 'unknown'
  /** Failure identity the tool reported, when it failed. */
  readonly code?: string
  /** First path-shaped argument, when the call names one. */
  readonly path?: string
}

/** What the host could confirm about one attempt's execution. */
export interface AttemptObservation {
  /**
   * Whether the child Session was observable at all. `false` means the host
   * cannot confirm any tool state, so it must not start a replacement.
   */
  readonly available: boolean
  readonly tools: readonly AttemptToolRecord[]
  readonly usage: AttemptUsage
  /** Tool calls that started but never reported a result. */
  readonly unpaired: readonly string[]
  /** Shell results that reported a background job; the host cannot confirm it ended. */
  readonly backgroundJobs: number
  /** Last assistant text, bounded; the attempt's own statement, not verified fact. */
  readonly finalText: string
}

/** One file a site changed, measured against the logical task's starting tree. */
export interface SiteFile {
  readonly path: string
  readonly status: 'added' | 'modified' | 'deleted'
  readonly added: number
  readonly removed: number
}

/** Everything the host captured about one unverified attempt. */
export interface SiteFacts {
  readonly logicalTaskId: string
  readonly attemptId: string
  /** 1-based attempt number inside the logical task. */
  readonly attempt: number
  readonly childId?: string
  /** Why the attempt ended, from the host's point of view. */
  readonly termination: AttemptTermination
  readonly stopReason: string
  readonly tools: readonly AttemptToolRecord[]
  readonly unpaired: readonly string[]
  readonly backgroundJobs: number
  readonly usage: AttemptUsage
  readonly files: readonly SiteFile[]
  /** Complete diff against the logical task's starting tree, including new and deleted files. */
  readonly patch: string
  readonly patchSha256: string
  /** Absolute path the patch was archived to, when an artifact directory is configured. */
  readonly patchPath?: string
  readonly acceptance: {
    readonly command: string
    /** Whether the host actually ran the command. `false` means no result exists. */
    readonly attempted: boolean
    readonly passed: boolean
    readonly output: string
  }
  readonly verified: readonly string[]
  readonly unverified: readonly string[]
  readonly remaining: readonly string[]
  readonly finalText: string
  /**
   * Host settlement facts for the attempt that produced this site.
   *
   * A verified checkpoint is a different fact from "the segment passed": it
   * names exactly which checkpoint the host proved, when, and whether the
   * executor was stopped by the host or ended on its own.
   */
  readonly settlement?: {
    readonly checkpoint: string
    readonly verified: boolean
    readonly verifiedAt?: 'runtime_boundary' | 'post_session'
    readonly hostStopReason: string
    readonly modelStopReason?: string
    readonly runs: number
    readonly cacheHits: number
    readonly patchSha256?: string
  }
}

/** Why one execution attempt stopped short of a verified result. */
export type AttemptTermination =
  | 'verification_failed'
  | 'malformed_response'
  | 'timeout'
  | 'cancelled'
  | 'error'
  /** The host verified the checkpoint at a step boundary and stopped the executor. */
  | 'checkpoint_settled'
  /** The executor ended on its own; the host proved the final tree afterwards. */
  | 'verified_after_session'

/** Budget the whole logical task started with, and what the chain already spent. */
export interface ChainBudget {
  readonly attempt: number
  readonly maxAttempts: number
  readonly spentTokens: number
  readonly totalTokenBudget: number | undefined
  readonly spentMs: number
  readonly totalTimeoutMs: number
  /** Requests every attempt so far reported. */
  readonly requests: number
  /** Requests that produced a message, across every attempt so far. */
  readonly responses?: number
  /** Requests that settled without a message, across every attempt so far. */
  readonly failedRequests?: number
  /** True when a failed request reported no usage, so `spentTokens` is a lower bound. */
  readonly failedUsageUnknown?: boolean
}

/** Tool names whose unpaired call cannot have changed the workspace. */
const READ_ONLY_TOOLS = new Set([
  'read', 'read_file', 'view', 'view_file', 'glob', 'grep', 'ls', 'list', 'find', 'search',
  'stat', 'todo_write', 'job_output', 'job_list', 'job_wait', 'agent_list',
])

/** A completed shell result text that reports a still-unknown background job. */
const BACKGROUND_JOB = /started background job|background job [\w-]+/iu

/** Read one attempt's committed events into host-observable execution facts. */
export function observeAttempt(events: readonly SessionEvent[] | undefined): AttemptObservation {
  const usage: {
    requests: number
    responses: number
    failedRequests: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
    failedTokens?: number
    failedUsageUnknown: boolean
  } = {
    requests: 0, responses: 0, failedRequests: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0,
    failedUsageUnknown: false,
  }
  if (events === undefined) {
    return { available: false, tools: [], usage, unpaired: [], backgroundJobs: 0, finalText: '' }
  }
  const calls = new Map<string, { name: string; path?: string }>()
  const settled = new Set<string>()
  const tools: AttemptToolRecord[] = []
  let backgroundJobs = 0
  let finalText = ''
  for (const event of events) {
    switch (event.type) {
      case 'tool/call': {
        const data = event.data
        calls.set(data.callId, { name: data.name, ...callPath(data.name, data.arguments) })
        break
      }
      case 'tool/result': {
        const data = event.data
        const callId: string = data.message.toolCallId
        const call = calls.get(callId)
        settled.add(callId)
        const code = data.error?.code
        tools.push({
          name: call?.name ?? 'unknown',
          status: data.message.isError === true ? 'error' : 'ok',
          ...code === undefined ? {} : { code },
          ...call?.path === undefined ? {} : { path: call.path },
        })
        if (BACKGROUND_JOB.test(textOf(data.message.content))) backgroundJobs += 1
        break
      }
      case 'assistant/message': {
        const data = event.data
        usage.requests += 1
        usage.responses += 1
        if (data.usage !== undefined) {
          usage.inputTokens += data.usage.inputTokens
          usage.outputTokens += data.usage.outputTokens
          usage.cacheReadTokens += data.usage.cacheReadTokens ?? 0
          usage.totalTokens += data.usage.totalTokens
            ?? data.usage.inputTokens + data.usage.outputTokens
        }
        const text = extractTextContent(data.message.content).trim()
        if (text !== '') finalText = text
        break
      }
      case 'assistant/attempt': {
        // A request that settled without a message. Its usage, when the
        // provider reported one, is real spend and stays separate.
        usage.requests += 1
        usage.failedRequests += 1
        const reported = attemptedUsage(event.data.stream)
        if (reported === undefined) usage.failedUsageUnknown = true
        else usage.failedTokens = (usage.failedTokens ?? 0) + reported
        break
      }
      default:
        break
    }
  }
  for (const [callId, call] of calls) {
    if (!settled.has(callId)) tools.push({ name: call.name, status: 'unknown', ...call.path === undefined ? {} : { path: call.path } })
  }
  const unpaired = [...calls].filter(([callId]) => !settled.has(callId)).map(([, call]) => call.name)
  return {
    available: true,
    tools,
    usage,
    unpaired,
    backgroundJobs,
    finalText: finalText.slice(0, 600),
  }
}

/**
 * Decide whether the host can safely hand this site to a new session.
 *
 * The site is on disk and the host measured it itself, but an unconfirmed
 * side effect — a started tool call with no recorded result, or a shell
 * background job — could still be running or could still land. Those are the
 * only reasons to refuse: a wrong or incomplete edit is safe to continue from.
 * @param observation - host-observed execution facts for the attempt.
 * @returns whether a replacement may start, and the reason when it may not.
 */
export function siteIsSafe(observation: AttemptObservation): { safe: boolean; reason?: string } {
  if (!observation.available) return { safe: false, reason: 'child_events_unavailable' }
  const unsafe = observation.unpaired.filter(name => !READ_ONLY_TOOLS.has(name))
  if (unsafe.length > 0) return { safe: false, reason: `unconfirmed_tool_call:${unsafe.join(',')}` }
  if (observation.backgroundJobs > 0) return { safe: false, reason: 'background_job_unconfirmed' }
  return { safe: true }
}

/** File status and line counts of one change against the task's starting tree. */
export function describeFile(
  path: string,
  before: string | undefined,
  after: string | undefined,
): SiteFile {
  const beforeLines = before === undefined ? [] : splitLines(before)
  const afterLines = after === undefined ? [] : splitLines(after)
  const { added, removed } = countChanges(beforeLines, afterLines)
  return {
    path,
    status: before === undefined ? 'added' : after === undefined ? 'deleted' : 'modified',
    added,
    removed,
  }
}

/** One changed file's two texts, as the host snapshotted them. */
export interface SiteChange {
  readonly path: string
  readonly before: string | undefined
  readonly after: string | undefined
}

/**
 * Export one complete unified diff over every change, with new and deleted
 * files included, plus its SHA256.
 * @param changes - files whose host-snapshotted texts differ.
 * @returns the patch text and the digest that anchors it.
 */
export function buildSitePatch(changes: readonly SiteChange[]): { patch: string; sha256: string } {
  const patch = [...changes]
    .sort((left, right) => left.path.localeCompare(right.path))
    .map(change => unifiedDiff(change.path, change.before ?? '', change.after ?? ''))
    .join('')
  return { patch, sha256: createHash('sha256').update(patch).digest('hex') }
}

/** Render the pack one replacement session starts from. */
export function renderRecoveryPack(
  site: SiteFacts,
  budget: ChainBudget,
  options: { readonly editLimit?: number } = {},
): string {
  const files = site.files.length === 0
    ? '(none — the attempt changed no file)'
    : site.files.map(file => `- ${file.path} (${file.status}, +${file.added} -${file.removed})`).join('\n')
  const tools = site.tools.length === 0
    ? '(no tool call was observed)'
    : site.tools.slice(-20).map(tool => `- ${tool.name} ${tool.status}${tool.code === undefined ? '' : ` (${tool.code})`}${tool.path === undefined ? '' : ` ${tool.path}`}`).join('\n')
  const remaining = budget.totalTokenBudget === undefined
    ? `${budget.maxAttempts - budget.attempt} attempt(s); ${Math.max(0, Math.round((budget.totalTimeoutMs - budget.spentMs) / 1000))}s`
    : `${budget.maxAttempts - budget.attempt} attempt(s); ${Math.max(0, budget.totalTokenBudget - budget.spentTokens)} of ${budget.totalTokenBudget} tokens; ${Math.max(0, Math.round((budget.totalTimeoutMs - budget.spentMs) / 1000))}s`
  // Three outcomes, not two: a command that never ran produced no evidence
  // either way, and saying "not passed" would report evidence that does not exist.
  const acceptance = site.acceptance.attempted
    ? `[check result] acceptance \`${site.acceptance.command}\` → ${site.acceptance.passed ? 'passed' : 'failed'}`
    : `[check result] acceptance \`${site.acceptance.command}\` → not executed (the attempt ended before the host ran it; this is not a failed check)`
  const spentNote = budget.failedUsageUnknown === true
    ? `${budget.spentTokens} tokens over ${budget.requests} request(s) (${budget.failedRequests ?? 0} failed request(s), usage partly unknown), ${Math.round(budget.spentMs / 1000)}s`
    : `${budget.spentTokens} tokens over ${budget.requests} request(s)`
      + (budget.responses === undefined ? '' : ` (${budget.responses} responses, ${budget.failedRequests ?? 0} failed request(s))`)
      + `, ${Math.round(budget.spentMs / 1000)}s`
  return [
    'RECOVERY PACK — a previous session of this same logical task stopped without a verified result.',
    'The site is on disk. Read the actual files before you change them; nothing below replaces reading them.',
    '',
    `logical task: ${site.logicalTaskId}`,
    `attempt: ${site.attempt} of ${budget.maxAttempts} (${site.attemptId})`,
    `previous session: ${site.childId ?? 'unknown'}`,
    `termination: ${site.termination} (stop reason: ${site.stopReason})`,
    `site patch: ${site.patchPath ?? '(not archived)'} sha256 ${site.patchSha256}`,
    'The patch is the complete diff against this segment\'s starting tree, including new and deleted files.',
    '',
    '[host observation] changed files',
    files,
    '',
    '[host observation] tool calls, newest last',
    tools,
    site.unpaired.length === 0 ? '' : `[host observation] calls that never reported a result: ${site.unpaired.join(', ')}`,
    site.backgroundJobs === 0 ? '' : `[host observation] ${site.backgroundJobs} shell result(s) reported a background job; the host did not confirm it ended.`,
    '',
    ...site.settlement === undefined ? [] : [
      site.settlement.verified
        ? `[host settlement] checkpoint \`${site.settlement.checkpoint}\` → verified (${site.settlement.verifiedAt === 'post_session' ? 'after the session ended' : 'at a step boundary'}).`
        : `[host settlement] checkpoint \`${site.settlement.checkpoint}\` → not verified (${site.settlement.hostStopReason}).`,
      `[host settlement] host stop reason: ${site.settlement.hostStopReason}; the attempt's own stop reason: ${site.settlement.modelStopReason ?? 'unknown'} — these are separate.`,
      `[host settlement] host checks: ${site.settlement.runs} run, ${site.settlement.cacheHits} served from an identical tree.`,
      '',
    ],
    acceptance,
    site.acceptance.attempted && site.acceptance.output.trim() !== ''
      ? indent(site.acceptance.output.trim().slice(-800), '  ')
      : '',
    '',
    site.acceptance.attempted && site.acceptance.passed
      ? `[host observation] verified: acceptance \`${site.acceptance.command}\` passed.`
      : '[host observation] verified: none — no host-run check covers the site as it stands.',
    site.acceptance.attempted
      ? '[host observation] unverified: the changed files and the remaining segment.'
      : `[host observation] unverified: the changed files, the remaining segment, and the acceptance command \`${site.acceptance.command}\` (never executed).`,
    '',
    '[task] remaining goal, unchanged from the original declaration',
    ...site.remaining.map(line => `- ${line}`),
    '',
    site.finalText.trim() === '' ? '' : `[previous model statement — unverified, truncated]\n${site.finalText.trim()}`,
    '[budget] shared by the whole logical task; a new session does not reset it',
    `- remaining: ${remaining}`,
    `- already spent: ${spentNote}`,
    '',
    'Work directly in this repository. Keep or undo the previous changes as the remaining goal requires —',
    'the earlier attempt is not a decision you must preserve, and its files may be wrong or incomplete.',
    'Do not repeat the previous transcript, do not use the network, and do not modify files unrelated to this goal.',
    options.editLimit === undefined ? '' : `Keep every edit or write call small: each string field (old_string, new_string, content) may carry at most ${options.editLimit} characters. Split a larger change into several sequential calls.`,
    'Report each changed path with a concise 1-2 line summary, then report the acceptance command and its result.',
  ].filter(line => line !== '').join('\n')
}

/**
 * Compose the bounded native state block describing one captured site.
 *
 * It carries facts only: the changed paths with line counts, the host-run
 * check result, what stays unverified, and the shared budget left. The
 * previous attempt's prose is reduced to a short excerpt so a repetitive or
 * corrupted generation cannot travel into the next Decision or the next child.
 */
export function recoveryState(site: SiteFacts, budget: ChainBudget): Record<string, unknown> {
  return {
    logicalTask: {
      id: site.logicalTaskId,
      attempt: site.attempt,
      maxAttempts: budget.maxAttempts,
      previousSession: site.childId ?? 'unknown',
    },
    site: {
      patchSha256: site.patchSha256,
      termination: site.termination,
      stopReason: site.stopReason,
      changedFiles: site.files.slice(0, 12).map(file => ({
        path: file.path, status: file.status, added: file.added, removed: file.removed,
      })),
      toolCalls: site.tools.length,
      toolErrors: site.tools.filter(tool => tool.status === 'error').length,
      toolUnconfirmed: site.unpaired.length,
      verified: site.verified.slice(0, 4),
      unverified: site.unverified.slice(0, 6),
      ...site.settlement === undefined ? {} : {
        settlement: {
          checkpoint: site.settlement.checkpoint,
          verified: site.settlement.verified,
          verifiedAt: site.settlement.verifiedAt ?? 'not_verified',
          hostStopReason: site.settlement.hostStopReason,
          modelStopReason: site.settlement.modelStopReason ?? 'unknown',
          runs: site.settlement.runs,
          cacheHits: site.settlement.cacheHits,
        },
      },
      acceptance: {
        command: site.acceptance.command,
        state: site.acceptance.attempted ? (site.acceptance.passed ? 'passed' : 'failed') : 'not_executed',
        attempted: site.acceptance.attempted,
        passed: site.acceptance.passed,
        output: site.acceptance.attempted ? site.acceptance.output.slice(-300) : '',
      },
    },
    budget: {
      spentTokens: budget.spentTokens,
      totalTokenBudget: budget.totalTokenBudget ?? 'uncapped',
      spentMs: budget.spentMs,
      totalTimeoutMs: budget.totalTimeoutMs,
      requests: budget.requests,
      ...budget.responses === undefined ? {} : { responses: budget.responses },
      ...budget.failedRequests === undefined ? {} : { failedRequests: budget.failedRequests },
      ...budget.failedUsageUnknown === true ? { usageUnknownForFailedRequests: true } : {},
      attemptsLeft: budget.maxAttempts - budget.attempt,
    },
    previousAttemptStatement: site.finalText.slice(0, 300),
  }
}

/** Split text into lines, keeping no trailing empty line for a final newline. */
function splitLines(text: string): string[] {
  if (text === '') return []
  // Line endings are preserved so a patch matches the file byte for byte,
  // including CRLF in a workspace checked out on Windows.
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Longest-common-subsequence diff of two line arrays, bounded in size. */
function countChanges(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const operations = diffOperations(before, after)
  let added = 0
  let removed = 0
  for (const operation of operations) {
    if (operation.kind === 'add') added += 1
    else if (operation.kind === 'remove') removed += 1
  }
  return { added, removed }
}

interface DiffOperation {
  readonly kind: 'same' | 'add' | 'remove'
  readonly line: string
}

/** Line diff above which the table is skipped and the file is replaced wholesale. */
const DIFF_LINE_LIMIT = 1_500

/** Common-prefix/suffix-trimmed LCS diff; replaced wholesale past the table limit. */
function diffOperations(before: readonly string[], after: readonly string[]): DiffOperation[] {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1
    endAfter -= 1
  }
  const head = before.slice(0, start).map((line): DiffOperation => ({ kind: 'same', line }))
  const tail = before.slice(endBefore).map((line): DiffOperation => ({ kind: 'same', line }))
  const left = before.slice(start, endBefore)
  const right = after.slice(start, endAfter)
  if (left.length > DIFF_LINE_LIMIT || right.length > DIFF_LINE_LIMIT) {
    return [
      ...head,
      ...left.map((line): DiffOperation => ({ kind: 'remove', line })),
      ...right.map((line): DiffOperation => ({ kind: 'add', line })),
      ...tail,
    ]
  }
  return [...head, ...lcsOperations(left, right), ...tail]
}

/** Table-backed LCS backtrack over two line arrays. */
function lcsOperations(left: readonly string[], right: readonly string[]): DiffOperation[] {
  const rows = left.length + 1
  const columns = right.length + 1
  const table = new Uint32Array(rows * columns)
  const score = (row: number, column: number): number => table[row * columns + column] ?? 0
  const lineOf = (lines: readonly string[], index: number): string => lines[index] ?? ''
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < columns; j += 1) {
      table[i * columns + j] = lineOf(left, i - 1) === lineOf(right, j - 1)
        ? score(i - 1, j - 1) + 1
        : Math.max(score(i - 1, j), score(i, j - 1))
    }
  }
  const operations: DiffOperation[] = []
  let i = left.length
  let j = right.length
  while (i > 0 && j > 0) {
    if (lineOf(left, i - 1) === lineOf(right, j - 1)) {
      operations.push({ kind: 'same', line: lineOf(left, i - 1) })
      i -= 1
      j -= 1
    } else if (score(i - 1, j) >= score(i, j - 1)) {
      operations.push({ kind: 'remove', line: lineOf(left, i - 1) })
      i -= 1
    } else {
      operations.push({ kind: 'add', line: lineOf(right, j - 1) })
      j -= 1
    }
  }
  while (i > 0) {
    operations.push({ kind: 'remove', line: lineOf(left, i - 1) })
    i -= 1
  }
  while (j > 0) {
    operations.push({ kind: 'add', line: lineOf(right, j - 1) })
    j -= 1
  }
  return operations.reverse()
}

/** Render one file's diff in unified form with three lines of context. */
function unifiedDiff(path: string, before: string, after: string): string {
  const operations = diffOperations(splitLines(before), splitLines(after))
  const changed = operations.flatMap((operation, index) => operation.kind === 'same' ? [] : [index])
  if (changed.length === 0) return ''
  // Merge changes separated by six or fewer unchanged lines into one hunk.
  const groups: { first: number; last: number }[] = []
  for (const index of changed) {
    const group = groups.at(-1)
    if (group !== undefined && index - group.last - 1 <= 6) group.last = index
    else groups.push({ first: index, last: index })
  }
  // Line numbers each operation starts at on both sides, so a hunk header
  // names the real offsets even after earlier insertions or deletions.
  const offsets: { old: number; next: number }[] = []
  let oldBefore = 0
  let newBefore = 0
  for (const operation of operations) {
    offsets.push({ old: oldBefore, next: newBefore })
    if (operation.kind !== 'add') oldBefore += 1
    if (operation.kind !== 'remove') newBefore += 1
  }
  const hunks = groups.map((group) => {
    const start = Math.max(0, group.first - 3)
    const slice = operations.slice(start, Math.min(operations.length, group.last + 4))
    const offset = offsets[start] ?? { old: 0, next: 0 }
    const oldLines = slice.filter(operation => operation.kind !== 'add').length
    const newLines = slice.filter(operation => operation.kind !== 'remove').length
    return `@@ -${offset.old + 1},${oldLines} +${offset.next + 1},${newLines} @@\n`
      + slice.map(renderOperation).join('')
  })
  return `--- a/${path}\n+++ b/${path}\n${hunks.join('')}`
}

/** One diff line with its unified prefix and terminator. */
function renderOperation(operation: DiffOperation): string {
  const prefix = operation.kind === 'same' ? ' ' : operation.kind === 'add' ? '+' : '-'
  return `${prefix}${operation.line}\n`
}

/** First path-shaped argument of one tool call, when the call names one. */
function callPath(name: string, argumentsJson: string): { path?: string } {
  if (name !== 'read' && name !== 'edit' && name !== 'write' && name !== 'apply_patch') return {}
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (parsed === null || typeof parsed !== 'object') return {}
    const path = (parsed as Record<string, unknown>)['path']
    return typeof path === 'string' ? { path: path.slice(0, 200) } : {}
  } catch {
    return {}
  }
}

/** Concatenated text content of one tool result. */
function textOf(content: readonly ContentBlock[]): string {
  return extractTextContent(content)
}

/**
 * Total tokens a failed attempt's stream reported, or `undefined` when it
 * reported none. Never zero: absence is unknown, not a measured zero.
 */
function attemptedUsage(stream: readonly AssistantStreamRecord[]): number | undefined {
  let total: number | undefined
  for (const record of stream) {
    if (record.type !== 'chunk' || record.chunk?.type !== 'usage') continue
    const usage = record.chunk.usage
    if (usage === undefined) continue
    const value = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    total = (total ?? 0) + value
  }
  return total
}

/** Indent every line of one block. */
function indent(text: string, prefix: string): string {
  return text.split('\n').map(line => `${prefix}${line}`).join('\n')
}
