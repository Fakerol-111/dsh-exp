/**
 * Model-facing `request_delegation` tool: the parent declares one bounded work
 * segment and the host decides who executes it before the parent starts it.
 *
 * This is the only path that can route a segment the parent has not begun. The
 * Agent Loop offer reads the declaration one step after its tool batch ran, so a
 * segment declared there is usually already complete; an explicit call is made
 * before the work happens.
 *
 * When the host derives candidates from the parent's own tool activity, the
 * same tool also answers a `HOST CANDIDATE` message: the parent supplies a
 * one-sentence goal, may override any evidence field, or reports the candidate
 * as stale. The tool's schema then makes every evidence field optional, because
 * the host candidate already holds them.
 *
 * @module @deepseek-ai/dsh-decision-routing/tool
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { DecisionRoutingService } from './service.ts'
import type { DecisionSegmentOutcome } from './types.ts'

/** Stable tool name the parent calls. */
export const SEGMENT_TOOL_NAME = 'request_delegation'

/** Prompt section that explains the tool and its limits. */
export const SEGMENT_PROMPT_SECTION = 'decision-routing:segment-tool'

/** Model-facing rule for the explicit segment tool. */
export const SEGMENT_TOOL_PROMPT = `After inspecting the repository and before your first implementation edit, submit your next concrete work segment with \`request_delegation\`. Choose the smallest useful unit with its own acceptance command. Keep changes that share lifecycle state together; separate independent user requirements instead of declaring the whole task as one segment.

Give goal, scope, known_facts, independence, expected_result, and acceptance. known_facts names concrete code observations and dependencies you have confirmed. independence describes which dependencies are satisfied, what still needs the parent conversation, and any shared invariant or uncertainty. Do not certify the segment as independent just to get it delegated: the Decision model judges suitability from your report. acceptance is one command the host runs from the repository root and must pass when this unit is complete.

The host asks the Decision model who executes that unit. If it keeps the unit with you, implement that unit yourself. If it delegates, the host suspends the call, a small model works in this repository, the host runs acceptance, and the tool returns the changed files and actual verification outcome. Failed changes are rolled back; then complete the unit yourself. Re-read files changed by the child before editing them.

After a unit settles, submit another candidate only when the goal, scope, dependencies, or acceptance materially change. Do not ask repeatedly about an unchanged unit, submit already implemented work, or nominate commits, cleanup, or routine final test execution. If you still lack code facts, inspect first; report uncertainties explicitly instead of inventing facts.`

/**
 * Extra model-facing rule for the explicit tool when the host may derive
 * candidates itself. It stays out of the prompt when generation is off, so the
 * parent-nominated control keeps its original text.
 */
export const CANDIDATE_TOOL_PROMPT = 'When the host sends a HOST CANDIDATE message, it was derived from your own tool results '
  + 'and is neither an approval nor a certification of independence. If it matches the next work you intend, call '
  + '`request_delegation` with candidate=<id> and a one-sentence goal; pass any field you disagree with to override it. '
  + 'If it is stale, wrong, or already done, call with candidate=<id> and stale=true plus a one-line correction. '
  + 'Do not confirm a candidate just to get it delegated, and do not edit its scope before answering it.'

/** Options that shape the registered tool for one policy. */
export interface SegmentToolOptions {
  /** Whether the host derives candidates and accepts a candidate id instead of a full handoff. */
  readonly candidateGeneration?: boolean
}

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const TOOL_DESCRIPTION = 'Declare one bounded, independently verifiable work segment and let the host decide whether the parent or a '
  + 'delegated candidate executes it. Call it before starting that segment. Returns whether the segment was delegated and '
  + 'verified, or kept with you to do yourself.'

/** Description used when the host may also propose candidates of its own. */
const CANDIDATE_TOOL_DESCRIPTION = `${TOOL_DESCRIPTION} The host may also send a HOST CANDIDATE message derived from your tool `
  + 'results; answer it by calling this tool with candidate=<id> and a one-sentence goal, correcting any field you disagree '
  + 'with, or with stale=true when it is wrong or already done.'

/** Typed view of the arguments of either schema shape. */
interface SegmentArguments {
  readonly goal: string
  readonly scope?: string
  readonly known_facts?: string
  readonly independence?: string
  readonly expected_result?: string
  readonly acceptance?: string
  readonly candidate?: string
  readonly stale?: boolean
  readonly correction?: string
}

/** Assemble the request the service routes, from the fields the parent supplied. */
function requestOf(args: SegmentArguments): {
  readonly goal: string
  readonly scope: string
  readonly knownFacts: string
  readonly independence: string
  readonly expectedResult: string
  readonly acceptance: string
} {
  return {
    goal: args.goal,
    scope: args.scope ?? '',
    knownFacts: args.known_facts ?? '',
    independence: args.independence ?? '',
    expectedResult: args.expected_result ?? '',
    acceptance: args.acceptance ?? '',
  }
}

/**
 * Run one tool call against the mounted service.
 * @param service - mounted Decision routing service.
 * @param args - the parent's arguments.
 * @param agent - calling Agent, when the host resolved one.
 * @param signal - the tool call's cancellation.
 * @param candidateGeneration - whether a candidate id may be answered.
 * @returns the model-facing tool result text.
 */
async function runSegment(
  service: DecisionRoutingService,
  args: SegmentArguments,
  agent: Parameters<DecisionRoutingService['requestSegment']>[0]['agent'] | undefined,
  signal: AbortSignal,
  candidateGeneration: boolean,
): Promise<string> {
  if (agent === undefined) return 'The host could not resolve the calling agent; do this work yourself now.'
  const candidate = candidateGeneration && typeof args.candidate === 'string' ? args.candidate.trim() : ''
  if (candidate !== '') {
    const outcome: DecisionSegmentOutcome = await service.requestSegment({
      agent,
      request: requestOf(args),
      candidate: {
        id: candidate,
        ...typeof args.stale === 'boolean' ? { stale: args.stale } : {},
        ...typeof args.correction === 'string' && args.correction.trim() !== ''
          ? { correction: args.correction.trim() }
          : {},
      },
      signal,
    })
    return outcome.message
  }
  if (candidateGeneration && [args.scope, args.known_facts, args.independence, args.expected_result, args.acceptance]
    .some(value => typeof value !== 'string' || value.trim() === '')) {
    return 'A segment declared without a candidate id needs scope, known_facts, independence, expected_result, and acceptance. '
      + 'Inspect the code, call again with those fields or with a host candidate id, or do this work yourself now.'
  }
  const outcome = await service.requestSegment({ agent, request: requestOf(args), signal })
  return outcome.message
}

/**
 * Register the explicit segment tool and its prompt section.
 * @param ctx - plugin context; the tool mounts only where a tool registry exists.
 * @param service - mounted Decision routing service.
 * @param options - whether the host may derive candidates and accept a candidate id.
 * @returns the registration fiber, or undefined when no tool registry is present.
 */
export function registerSegmentTool(
  ctx: Context,
  service: DecisionRoutingService,
  options: SegmentToolOptions = {},
): Fiber & PromiseLike<Fiber> {
  const candidates = options.candidateGeneration === true
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: SEGMENT_PROMPT_SECTION,
      order: promptCtx.systemPrompt.getSectionOrder('WORK_INTENT_POLICY'),
      text: context => context.agent?.session.header.origin === 'subagent'
        ? ''
        : candidates ? `${SEGMENT_TOOL_PROMPT}\n\n${CANDIDATE_TOOL_PROMPT}` : SEGMENT_TOOL_PROMPT,
    })
  })
  return ctx.inject(['tools'], (toolCtx) => {
    if (candidates) {
      toolCtx.tools.register(defineTool({
        name: SEGMENT_TOOL_NAME,
        description: CANDIDATE_TOOL_DESCRIPTION,
        parameters: {
          goal: {
            type: 'string',
            required: true,
            description: 'One sentence naming the behavior this segment must produce.',
          },
          candidate: {
            type: 'string',
            description: 'Id of a HOST CANDIDATE message (for example "seg-1"). Omit only when declaring a full segment yourself.',
          },
          stale: {
            type: 'boolean',
            description: 'Answer that the candidate is stale, wrong, or already done; the host calls no Decision.',
          },
          correction: {
            type: 'string',
            description: 'One line stating what is wrong with the candidate, used with stale=true.',
          },
          scope: {
            type: 'string',
            description: 'Override the candidate scope; omit to use the host candidate scope.',
          },
          known_facts: {
            type: 'string',
            description: 'Override the candidate facts; omit to use the evidence the host already cited.',
          },
          independence: {
            type: 'string',
            description: 'Override the candidate independence statement; omit to keep it explicitly unconfirmed.',
          },
          expected_result: {
            type: 'string',
            description: 'Override the candidate expected result; omit for a patch.',
          },
          acceptance: {
            type: 'string',
            description: 'Override the candidate acceptance command; omit to re-run the observed failing check.',
          },
        },
        output: TEXT_OUTPUT,
        timeoutMs: 900_000,
        async execute(args, exec) {
          return runSegment(service, args, exec.agent, exec.signal, true)
        },
      }))
      return
    }
    toolCtx.tools.register(defineTool({
      name: SEGMENT_TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: {
        goal: {
          type: 'string',
          required: true,
          description: 'The specific problem this segment solves, in one sentence.',
        },
        scope: {
          type: 'string',
          required: true,
          description: 'The files, symbols, or directories the segment may inspect or change.',
        },
        known_facts: {
          type: 'string',
          required: true,
          description: 'Concrete code facts and dependencies already confirmed before this call.',
        },
        independence: {
          type: 'string',
          required: true,
          description: 'Why the parent conversation and coupled shared invariants are not required for this segment.',
        },
        expected_result: {
          type: 'string',
          required: true,
          description: 'What the segment must produce: a patch, an analysis, or a verification.',
        },
        acceptance: {
          type: 'string',
          required: true,
          description: 'One command line the host runs verbatim from the repository root; it must pass once the segment is complete.',
        },
      },
      output: TEXT_OUTPUT,
      timeoutMs: 900_000,
      async execute(args, exec) {
        return runSegment(service, args, exec.agent, exec.signal, false)
      },
    }))
  })
}
