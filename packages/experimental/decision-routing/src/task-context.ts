/** Selection and rendering of recorded evidence for an automatic child task package. */

import { readNoulAnswer, type NativeDecisionRequest, type NativeDecisionResult, type NativeFailureReason } from './alibaba.ts'
import { boundHandoffText, type HandoffLimits } from './handoff.ts'
import type { TaskEvidence } from './signals.ts'
import type { TaskPackage } from './task-package.ts'

/** Validated limits for evidence selection by the Decision endpoint. */
export interface TaskContextSelectionLimits {
  /** Most eligible results retained from the current turn. */
  readonly maxCandidates: number
  /** Minimum probability required to pass a result to the executor. */
  readonly minProbability: number
}

/** Context handed to the child and the host facts needed to inspect that handoff. */
export interface TaskContext {
  readonly text: string
  /** Separate slots for the user's instructions and the experimental evidence section. */
  readonly parts?: { readonly task: string; readonly evidence: string }
  readonly audit: {
    readonly candidates: number
    readonly selected: readonly { readonly seq: number; readonly tool: string; readonly paths: readonly string[] }[]
    readonly chars: number
    readonly inputTokens?: number
    readonly reason?: NativeFailureReason | 'no_evidence' | 'context_too_large'
  }
}

interface TaskContextInput {
  readonly task: string
  readonly pkg: TaskPackage
  readonly evidence: readonly TaskEvidence[]
  readonly selection: TaskContextSelectionLimits
  readonly limits: HandoffLimits
  readonly maxStateBytes: number
}

/**
 * Preserve the original task and include the most relevant recorded results
 * that fit. Incomplete answers or endpoint failures keep the task-only context.
 * @param input - accepted task, child package, recent evidence, and budgets.
 * @param decide - configured native Decision caller with its own deadline.
 * @returns bounded child prompt text and the selection audit.
 */
export async function selectTaskContext(
  input: TaskContextInput,
  decide: (request: Pick<NativeDecisionRequest, 'state' | 'questions'>) => Promise<NativeDecisionResult>,
): Promise<TaskContext> {
  const task = input.task.trim()
  const taskText = task === '' ? '' : `原始用户任务与约束：\n${task}`
  const candidates: { id: string; tool: string; paths: readonly string[]; excerpt: string; seq: number }[] = []
  const fallback = (reason: NonNullable<TaskContext['audit']['reason']>, text = taskText, inputTokens?: number): TaskContext => ({
    text,
    audit: {
      reason, candidates: candidates.length, selected: [], chars: text.length,
      ...inputTokens === undefined ? {} : { inputTokens },
    },
  })
  if (taskText.length > input.limits.maxChars) return fallback('context_too_large', '')
  if (input.evidence.length === 0) return fallback('no_evidence')

  const state = {
    task: boundHandoffText(task, input.limits.perConversationChars).text,
    subtask: input.pkg.goal,
    entry_files: input.pkg.files,
    evidence: candidates,
  }
  let bytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
  for (const item of input.evidence) {
    if (candidates.length >= input.selection.maxCandidates) break
    const card = { id: `evidence_${String(item.seq)}`, tool: item.tool, paths: item.paths, excerpt: item.excerpt, seq: item.seq }
    const size = Buffer.byteLength(JSON.stringify(card), 'utf8') + (candidates.length === 0 ? 0 : 1)
    if (bytes + size > input.maxStateBytes) continue
    candidates.push(card)
    bytes += size
  }
  if (candidates.length === 0) return fallback('state_too_large')

  const questions = Object.fromEntries(candidates.map(card => [card.id, {
    type: 'noul' as const,
    instructions: `Would the recorded result "${card.id}" help complete this subtask or preserve a stated constraint? Use only the supplied evidence.`,
  }]))
  const result = await decide({ state, questions })
  if (result.kind === 'failure') return fallback(result.reason)
  const inputTokens = result.usage?.inputTokens
  const ranked: { card: typeof candidates[number]; probability: number }[] = []
  for (const card of candidates) {
    const read = readNoulAnswer(result.answers[card.id])
    if (!read.ok) return fallback('malformed_response', taskText, inputTokens)
    if (read.answer.noul >= input.selection.minProbability) {
      ranked.push({ card, probability: read.answer.noul })
    }
  }
  ranked.sort((first, second) => second.probability - first.probability)

  const selected: { seq: number; tool: string; paths: readonly string[] }[] = []
  let text = taskText
  for (const { card } of ranked) {
    if (selected.length >= input.limits.maxTools) break
    const heading = selected.length === 0 ? '本轮已记录的工具结果（供定位和核对）：\n' : ''
    const source = [card.tool, ...card.paths].join(' ')
    const block = `${text === '' ? '' : '\n\n'}${heading}${source}\n${card.excerpt}`
    if (text.length + block.length > input.limits.maxChars) continue
    text += block
    selected.push({ seq: card.seq, tool: card.tool, paths: card.paths })
  }
  return {
    text,
    audit: {
      candidates: candidates.length, selected, chars: text.length,
      ...inputTokens === undefined ? {} : { inputTokens },
    },
  }
}
