/** Renders admitted evidence in parent order within the child's text budget. */

import { encodedLength, type ContextTokenizer, type ContextUnit } from './context-chunker.ts'
import type { ScoredContext } from './context-selector.ts'
import type { TaskContext } from './task-context.ts'

/** Independent limits on the evidence appended to the fixed task package. */
export interface ContextBuilder {
  readonly maxEvidenceTokens: number
  readonly maxUnits: number
  readonly tokenizer?: ContextTokenizer
}

/** Rendered evidence and the budget decisions used to produce it. */
export interface BuiltContext {
  readonly context: TaskContext
  readonly evidenceText: string
  readonly evidenceTokens: number
  readonly attempts: readonly {
    readonly id: string
    readonly evidenceTokens?: number
    readonly action: 'selected' | 'token_limit' | 'unit_limit'
  }[]
  readonly selectedIds: readonly string[]
}

function renderUnit(unit: ContextUnit): string {
  const source = unit.source
  if (source.kind === 'assistant') return `[${unit.id}] 父 Agent 的可见判断\n${unit.text}`
  const path = source.paths.join(', ')
  const [first, last] = source.lineRange ?? []
  const location = first === undefined ? path : `${path}:${first}-${String(last)}`
  const label = [source.tool, location, source.outcome === 'test_failed' ? '测试失败' : ''].filter(Boolean).join(' ')
  return `[${unit.id}] ${label}\n${unit.text}`
}

function renderEvidence(units: readonly ContextUnit[]): string {
  if (units.length === 0) return ''
  const ordered = [...units].sort((left, right) => left.seq - right.seq || left.part - right.part)
  return `\n\n已观察证据（按父会话发生顺序，仅供核对）：\n\n${ordered.map(renderUnit).join('\n\n')}`
}

/**
 * Keep ranked units that fit and render them in their original order.
 * @param task - original user text, carried even when no evidence is selected.
 * @param selection - ranked units and selector audit.
 * @param builder - evidence budget, including rendered labels and separators.
 * @param estimate - runtime meter for deployments without a local tokenizer.
 * @returns text for the existing handoff template and per-unit budget decisions.
 */
export function buildChildContext(
  task: string, selection: ScoredContext, builder: ContextBuilder, estimate: (text: string) => number,
): BuiltContext {
  const selected: ContextUnit[] = []
  const attempts: BuiltContext['attempts'][number][] = []
  let evidenceText = ''
  let evidenceTokens = 0
  for (const unit of selection.ranked) {
    if (selected.length >= builder.maxUnits) {
      attempts.push({ id: unit.id, action: 'unit_limit' })
      continue
    }
    const proposed = renderEvidence([...selected, unit])
    const tokens = builder.tokenizer === undefined ? estimate(proposed) : encodedLength(builder.tokenizer, proposed)
    if (tokens > builder.maxEvidenceTokens) {
      attempts.push({ id: unit.id, action: 'token_limit', evidenceTokens: tokens })
      continue
    }
    selected.push(unit)
    evidenceText = proposed
    evidenceTokens = tokens
    attempts.push({ id: unit.id, action: 'selected', evidenceTokens: tokens })
  }
  const ordered = selected.sort((left, right) => left.seq - right.seq || left.part - right.part)
  const text = `原始用户任务与约束：\n${task}${evidenceText}`
  return {
    context: {
      text,
      parts: { task, evidence: evidenceText.trimStart() },
      audit: {
        candidates: selection.scores.filter(score => score.admitted).length,
        selected: ordered.map(unit => ({
          seq: unit.seq,
          tool: unit.source.kind === 'tool_result' ? unit.source.tool : 'assistant',
          paths: unit.source.kind === 'tool_result' ? unit.source.paths : [],
        })),
        chars: text.length,
        ...selection.inputTokens === undefined ? {} : { inputTokens: selection.inputTokens },
        ...selection.failure === undefined ? {} : { reason: selection.failure },
      },
    },
    evidenceText,
    evidenceTokens,
    attempts,
    selectedIds: ordered.map(unit => unit.id),
  }
}
