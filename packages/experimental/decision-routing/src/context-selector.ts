/** Admits a common candidate set and scores it against the frozen subtask. */

import { readNoulAnswer, type NativeDecisionRequest, type NativeDecisionResult } from './alibaba.ts'
import type { ContextUnit } from './context-chunker.ts'
import type { TaskPackage } from './task-package.ts'

/** How a context experiment orders admitted candidates. */
export interface ContextSelector {
  readonly strategy: 'jev' | 'recent' | 'none'
  readonly maxCandidates: number
  readonly question: string
  readonly minProbability: number
}

/** Why one candidate was kept out of the ranking or entered it. */
export interface ContextScore {
  readonly id: string
  readonly admitted: boolean
  readonly submitted: boolean
  readonly score?: number
  readonly reason?: 'disabled' | 'candidate_limit' | 'input_limit' | 'unscored' | 'below_threshold'
}

/** Scoring evidence and the ordering the builder should try. */
export interface ScoredContext {
  readonly scores: readonly ContextScore[]
  readonly ranked: readonly ContextUnit[]
  readonly request?: ContextDecisionRequest
  readonly inputTokens?: number
  readonly failure?: Extract<NativeDecisionResult, { kind: 'failure' }>['reason']
}

/** State and questions sent through the configured Decision route. */
export type ContextDecisionRequest = Pick<NativeDecisionRequest, 'state' | 'questions'>

/** Decision call owned by the delegating step, with its cancellation and deadline. */
export type ContextDecision = (request: ContextDecisionRequest) => Promise<NativeDecisionResult>

interface SelectionInput {
  readonly task: string
  readonly package: TaskPackage
  readonly allowedTools: readonly string[]
  readonly units: readonly ContextUnit[]
  readonly maxStateBytes: number
}

/** Default binary question applied to one candidate by ID. */
export const DEFAULT_CONTEXT_QUESTION = 'Would {unitId} supply concrete information that helps the child complete the subtask or verify a user constraint, given the task and instructions it already receives? Judge this unit as evidence, using the supplied state.'

/**
 * Rank admitted units using a single yes probability or a deterministic baseline.
 * @param input - immutable task state and candidates from the same dispatch.
 * @param selector - candidate limits and scoring policy.
 * @param decide - configured Decision request using the step's deadline.
 * @returns scores, exclusion reasons, and ranked whole units.
 */
export async function scoreContext(
  input: SelectionInput, selector: ContextSelector, decide: ContextDecision,
): Promise<ScoredContext> {
  if (selector.strategy === 'none') {
    return {
      ranked: [],
      scores: input.units.map(({ id }) => ({ id, admitted: false, submitted: false, reason: 'disabled' })),
    }
  }
  const units: ContextUnit[] = []
  const scores: ContextScore[] = []
  const state = { task: input.task, subtask: input.package, allowedTools: input.allowedTools, units }
  const newestFirst = [...input.units].sort((left, right) => right.seq - left.seq || left.part - right.part)
  for (const unit of newestFirst) {
    if (units.length >= selector.maxCandidates) {
      scores.push({ id: unit.id, admitted: false, submitted: false, reason: 'candidate_limit' })
      continue
    }
    units.push(unit)
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > input.maxStateBytes) {
      units.pop()
      scores.push({ id: unit.id, admitted: false, submitted: false, reason: 'input_limit' })
    }
  }
  if (units.length === 0) return { scores, ranked: [] }
  if (selector.strategy === 'recent') {
    return { scores: [...scores, ...units.map(({ id }) => ({ id, admitted: true, submitted: false }))], ranked: units }
  }
  const request: ContextDecisionRequest = {
    state,
    questions: Object.fromEntries(units.map(unit => [unit.id, {
      type: 'noul' as const,
      instructions: selector.question.replaceAll('{unitId}', unit.id),
    }])),
  }
  const result = await decide(request)
  if (result.kind === 'failure') {
    return {
      request, failure: result.reason, ranked: [],
      scores: [...scores, ...units.map(({ id }) => ({ id, admitted: true, submitted: true, reason: 'unscored' as const }))],
    }
  }
  const ranked: { unit: ContextUnit; score: number }[] = []
  for (const unit of units) {
    const parsed = readNoulAnswer(result.answers[unit.id])
    const common = { id: unit.id, admitted: true, submitted: true }
    if (!parsed.ok) {
      scores.push({ ...common, reason: 'unscored' })
      continue
    }
    const score = parsed.answer.noul
    if (score < selector.minProbability) {
      scores.push({ ...common, score, reason: 'below_threshold' })
    } else {
      scores.push({ ...common, score })
      ranked.push({ unit, score })
    }
  }
  ranked.sort((left, right) => right.score - left.score || left.unit.seq - right.unit.seq || left.unit.part - right.unit.part)
  return {
    scores, request, ranked: ranked.map(item => item.unit),
    ...result.usage === undefined ? {} : { inputTokens: result.usage.inputTokens },
  }
}
