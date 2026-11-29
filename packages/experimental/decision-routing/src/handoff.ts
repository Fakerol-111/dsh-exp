/**
 * Bounded execution-context handoff from the parent Session to a cheap segment.
 *
 * The Decision state stays minimal; this module builds the *executor's* input
 * instead. It selects, formats, deduplicates, and truncates facts the host
 * already recorded — the parent's settled tool results and the answers of
 * earlier cheap segments — so the next segment continues from the real
 * workspace state instead of restarting the investigation. Nothing here asks a
 * model for a summary, infers a conclusion, or copies provider-native replay
 * data; every entry keeps the tool name and target path that produced it.
 *
 * @module @deepseek-ai/dsh-decision-routing/handoff
 */

import { createHash } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { DecisionSegmentSettlementKind, DecisionSegmentStopClass } from './types.ts'
import { toolPaths, workspaceRelative } from './tool-meta.ts'

/** Explicit limits for one handoff text; all of them are configured, never inferred. */
export interface HandoffLimits {
  /** Complete character budget for the rendered handoff text. */
  readonly maxChars: number
  /** Character budget for one tool result body. */
  readonly perToolChars: number
  /** Most tool results the handoff may carry. */
  readonly maxTools: number
  /** Character budget for one earlier cheap answer. */
  readonly perAnswerChars: number
  /** Most parent conversation entries the handoff may carry. */
  readonly maxConversation: number
  /** Character budget for one parent conversation entry. */
  readonly perConversationChars: number
}

/** One parent message the handoff may carry, reduced to its visible text. */
export interface ConversationEntry {
  /** Who produced the message. */
  readonly role: 'user' | 'assistant'
  /** Complete visible text of the message. */
  readonly text: string
}

/** One earlier cheap segment's formally delivered result. */
export interface PriorSegmentDelivery {
  /** Parent step the segment ran before. */
  readonly step: number
  /** Settlement kind the host recorded. */
  readonly kind: DecisionSegmentSettlementKind
  /** Why the segment's work phase ended. */
  readonly stopClass: DecisionSegmentStopClass
  /** Delivered answer text; the empty string means the segment delivered none. */
  readonly answer: string
  /** Paths the segment changed, relative to the workspace. */
  readonly files: readonly string[]
}

/** Everything one handoff is built from. */
export interface HandoffInput {
  /** Paths the parent or an earlier segment already changed. */
  readonly changedFiles: readonly string[]
  /** Earlier cheap deliveries, newest last. */
  readonly prior: readonly PriorSegmentDelivery[]
  /** Parent Session events, oldest first. */
  readonly events: readonly SessionEvent[]
  /** Parent conversation entries, oldest first; empty when the caller carries none. */
  readonly conversation?: readonly ConversationEntry[]
  /**
   * Accepted task text, including the host constraints. At the first
   * pre-generation boundary the task is a claimed message that the parent
   * Session has not published yet, so it cannot be read back from `events`.
   */
  readonly task?: string
  /** Session workspace root used to make paths repository-relative. */
  readonly cwd: string | undefined
  /** Configured limits. */
  readonly limits: HandoffLimits
}

/** What the renderer actually delivered, for the audit record. */
export interface HandoffStats {
  /** Characters in the rendered text. */
  readonly chars: number
  /** Configured complete budget. */
  readonly limitChars: number
  /** Tool results the parent Session held with usable text. */
  readonly toolsAvailable: number
  /** Tool results the text carries. */
  readonly toolsIncluded: number
  /** Tool results left out for the budget or the entry cap. */
  readonly toolsOmitted: number
  /** Earlier deliveries the parent Session held. */
  readonly priorAvailable: number
  /** Earlier deliveries the text carries. */
  readonly priorIncluded: number
  /** Parent conversation entries the caller supplied. */
  readonly conversationAvailable: number
  /** Parent conversation entries the text carries. */
  readonly conversationIncluded: number
  /** Whether the accepted task text was carried separately from the conversation. */
  readonly taskIncluded: boolean
  /** Whether any included value was shortened; every shortening is marked in place. */
  readonly truncated: boolean
  /** SHA256 of the text, for correlating audit records. */
  readonly digest: string
}

/** One bounded handoff text and the facts about what it carries. */
export interface Handoff {
  /** Complete text appended to the cheap executor's package. */
  readonly text: string
  /** What was delivered. */
  readonly stats: HandoffStats
}

/** One settled parent tool result selected for the handoff. */
interface ToolEvidence {
  /** Registered tool name. */
  readonly tool: string
  /** Human-readable target: a repository path, a search pattern, or a bounded command. */
  readonly target: string
  /** Bounded result text. */
  readonly text: string
  /** Whether `text` omits part of the result. */
  readonly truncated: boolean
  /** Original result character count. */
  readonly chars: number
  /** Restored order: the event's position in the parent Session. */
  readonly order: number
}

/** Read a tool call's parsed arguments without trusting their shape. */
function argumentObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Extract the text blocks of one tool result message. */
function resultText(event: Extract<SessionEvent, { type: 'tool/result' }>): string {
  return event.data.message.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('')
}

/** One-line rendering of a shell command or search pattern, bounded. */
function oneLine(value: string, max = 160): string {
  const collapsed = value.replace(/\s+/gu, ' ').trim()
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`
}

/**
 * Read the label a tool result is filed under. A path-bearing tool keeps its
 * repository-relative path and declared line range; a shell command keeps a
 * bounded command line; a search keeps its pattern and scope. The label is
 * prompt data, never a host conclusion.
 */
function targetLabel(cwd: string | undefined, tool: string, args: Record<string, unknown> | undefined): string {
  if (args === undefined) return '(no arguments)'
  const paths = toolPaths(cwd, tool, args)
  if (paths.length > 0) {
    const offset = typeof args['offset'] === 'number' ? args['offset'] : undefined
    const limit = typeof args['limit'] === 'number' ? args['limit'] : undefined
    const range = offset === undefined && limit === undefined
      ? ''
      : ` (lines ${String(offset ?? 1)}-${limit === undefined ? '…' : String((offset ?? 1) + limit - 1)})`
    return `${paths.join(', ')}${range}`
  }
  const pattern = args['pattern']
  if (typeof pattern === 'string') {
    const scope = typeof args['path'] === 'string' ? ` in ${workspaceRelative(cwd, args['path'])}` : ''
    return `/${oneLine(pattern, 80)}/${scope}`
  }
  const command = args['command']
  if (typeof command === 'string') return oneLine(command)
  return '(no named target)'
}

/**
 * Keep the head and the tail of one value and state how much it omits. The
 * marker carries the original and shown character counts, so a shortened value
 * can never be mistaken for the complete one.
 * @param text - complete value.
 * @param maxChars - character budget including the marker.
 * @returns the bounded value and whether it was shortened.
 */
export function boundHandoffText(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  const marker = (shown: number): string => `…[truncated: ${String(shown)} of ${String(text.length)} chars]…`
  const reserve = marker(text.length).length
  if (maxChars <= reserve + 2) return { text: marker(0), truncated: true }
  const keep = maxChars - reserve
  const headLength = Math.ceil(keep * 0.6)
  const tailLength = keep - headLength
  return {
    text: `${text.slice(0, headLength)}${marker(headLength + tailLength)}${text.slice(text.length - tailLength)}`,
    truncated: true,
  }
}

/**
 * Collect the parent's settled tool results as handoff candidates, newest
 * first. A result with no text is not evidence and is skipped. An identical
 * (tool, target, text) triple keeps only its newest occurrence; a target read
 * several times keeps its two newest results, in order. Call ids, arguments,
 * usage, signatures, and stream data never enter the selection.
 */
function toolEvidence(input: HandoffInput): { readonly entries: ToolEvidence[]; readonly available: number } {
  const calls = new Map<string, { tool: string; args: Record<string, unknown> | undefined }>()
  const collected: ToolEvidence[] = []
  let order = 0
  for (const event of input.events) {
    if (event.type === 'tool/call') {
      calls.set(String(event.data.callId), {
        tool: event.data.name,
        args: argumentObject(event.data.arguments),
      })
      continue
    }
    if (event.type !== 'tool/result') continue
    order += 1
    const call = calls.get(String(event.data.message.toolCallId))
    const text = resultText(event).trim()
    if (call === undefined || text === '') continue
    const target = targetLabel(input.cwd, call.tool, call.args)
    const bounded = boundHandoffText(text, input.limits.perToolChars)
    collected.push({
      tool: call.tool,
      target,
      text: bounded.text,
      truncated: bounded.truncated,
      chars: text.length,
      order,
    })
  }
  const seen = new Set<string>()
  const perTarget = new Map<string, number>()
  const newestFirst: ToolEvidence[] = []
  for (const entry of [...collected].reverse()) {
    const identity = `${entry.tool}\u0000${entry.target}\u0000${createHash('sha256').update(entry.text).digest('hex')}`
    if (seen.has(identity)) continue
    const targetKey = `${entry.tool}\u0000${entry.target}`
    const used = perTarget.get(targetKey) ?? 0
    if (used >= 2) continue
    seen.add(identity)
    perTarget.set(targetKey, used + 1)
    newestFirst.push(entry)
  }
  return { entries: newestFirst, available: collected.length }
}

/** Render one earlier delivery, bounded; an empty answer says so explicitly. */
function renderPrior(delivery: PriorSegmentDelivery, limit: number): string {
  const files = delivery.files.length === 0 ? '无文件改动' : delivery.files.join(', ')
  const body = delivery.answer.trim() === ''
    ? '（没有交付文本）'
    : boundHandoffText(delivery.answer.trim(), limit).text
  return `### 第 ${String(delivery.step)} 步之前的 cheap 段：${delivery.kind}，停止原因 ${delivery.stopClass}\n`
    + `改动：${files}\n${body}`
}

/**
 * Build the bounded execution-context handoff for one cheap segment.
 *
 * Selection is deterministic: earlier cheap deliveries first (newest first),
 * then the parent's newest tool results, each bounded and marked when
 * shortened, until the configured character budget is spent. Omissions are
 * counted in the header, and the text never claims to be complete.
 * @param input - parent evidence, earlier deliveries, workspace state, and limits.
 * @returns the text to deliver and what it carries.
 */
export function buildHandoff(input: HandoffInput): Handoff {
  const limits = input.limits
  const sections: string[] = []
  const header = (
    toolsIncluded: number,
    toolsOmitted: number,
    priorIncluded: number,
    conversationIncluded: number,
  ): string[] => [
    '## Execution context handed off by the host',
    `Workspace paths already changed: ${input.changedFiles.length === 0 ? 'none' : input.changedFiles.join(', ')}`,
    `Earlier cheap deliveries included: ${String(priorIncluded)} of ${String(input.prior.length)}; `
      + `parent tool results included: ${String(toolsIncluded)} of ${String(toolsAvailable)}`
      + (toolsOmitted === 0 ? ' (nothing omitted)' : ` (${String(toolsOmitted)} omitted for the budget)`)
      + `; parent conversation entries included: ${String(conversationIncluded)} of ${String(conversationAvailable)}`,
    'This context is selected, deduplicated, and truncated deterministically by the host; each shortened value states the original size. It is not a summary and may be incomplete.',
    '',
  ]
  const priorText = input.prior
    .slice(-2)
    .reverse()
    .map(delivery => renderPrior(delivery, limits.perAnswerChars))
  const evidence = toolEvidence(input)
  const toolsAvailable = evidence.available
  // The accepted task is the one entry the executor cannot recover from the
  // Session at the first boundary, so it is rendered ahead of the conversation.
  const task = input.task?.trim() ?? ''
  const taskInConversation = task !== ''
    && (input.conversation ?? []).some(entry => entry.role === 'user' && entry.text.trim() === task)
  const taskText = task === '' || taskInConversation
    ? undefined
    : boundHandoffText(task, limits.perConversationChars).text
  const taskBlockChars = taskText === undefined ? 0 : '## Original task and requirements\n'.length + taskText.length + 2
  // The task and the parent's own words come first: half of what remains after
  // the header and earlier answers is offered to them, newest entry first.
  const conversationAvailable = (input.conversation ?? []).length
  const conversationBudget = Math.max(
    0,
    Math.floor((limits.maxChars - header(0, 0, 0, 0).join('\n').length
      - priorText.join('\n\n').length - taskBlockChars - 256) / 2),
  )
  let conversationUsed = 0
  const conversationBlocks: string[] = []
  for (const entry of [...(input.conversation ?? [])].reverse()) {
    const text = entry.text.trim()
    if (text === '') continue
    const block = `### ${entry.role}\n${boundHandoffText(text, limits.perConversationChars).text}`
    if (conversationUsed + block.length + 2 > conversationBudget) break
    conversationUsed += block.length + 2
    conversationBlocks.unshift(block)
  }
  const candidates = evidence.entries.slice(0, limits.maxTools)
  let used = 0
  const picked: ToolEvidence[] = []
  // The header is rendered twice to account for its own length; the second
  // render uses the final counts, so the budget check stays honest.
  const reserve = header(0, 0, 0, 0).join('\n').length
    + priorText.join('\n\n').length
    + taskBlockChars
    + conversationBlocks.join('\n\n').length
    + 256
  for (const entry of candidates) {
    const block = `- ${entry.tool} ${entry.target} → ${String(entry.chars)} chars\n${entry.text}`
    if (used + block.length + 2 > limits.maxChars - reserve) break
    used += block.length + 2
    picked.push(entry)
  }
  picked.sort((left, right) => left.order - right.order)
  const included = picked.length
  const omitted = Math.max(0, toolsAvailable - included)
  sections.push(...header(included, omitted, priorText.length, conversationBlocks.length))
  if (taskText !== undefined) sections.push('## Original task and requirements', taskText)
  if (conversationBlocks.length > 0) {
    sections.push('## Parent conversation (oldest first)', ...conversationBlocks)
  }
  if (priorText.length > 0) sections.push('## Earlier cheap deliveries', ...priorText)
  sections.push('## Parent tool results (oldest first)')
  if (picked.length === 0) {
    sections.push('(none carried by this handoff)')
  } else {
    for (const entry of picked) {
      sections.push(`- ${entry.tool} ${entry.target} → ${String(entry.chars)} chars`, entry.text)
    }
  }
  let text = sections.join('\n')
  if (text.length > limits.maxChars) {
    text = boundHandoffText(text, limits.maxChars).text
  }
  return {
    text,
    stats: {
      chars: text.length,
      limitChars: limits.maxChars,
      toolsAvailable,
      toolsIncluded: included,
      toolsOmitted: omitted,
      priorAvailable: input.prior.length,
      priorIncluded: priorText.length,
      conversationAvailable,
      conversationIncluded: conversationBlocks.length,
      taskIncluded: taskText !== undefined,
      truncated: picked.some(entry => entry.truncated) || text.includes('[truncated:'),
      digest: createHash('sha256').update(text).digest('hex'),
    },
  }
}
