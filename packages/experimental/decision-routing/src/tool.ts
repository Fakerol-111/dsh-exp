/**
 * Model-facing `request_delegation` tool: the parent declares one bounded work
 * segment and the host decides who executes it before the parent starts it.
 *
 * This is the only path that can route a segment the parent has not begun. The
 * Agent Loop offer reads the declaration one step after its tool batch ran, so a
 * segment declared there is usually already complete; an explicit call is made
 * before the work happens.
 *
 * @module @deepseek-ai/dsh-decision-routing/tool
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { DecisionRoutingService } from './service.ts'

/** Stable tool name the parent calls. */
export const SEGMENT_TOOL_NAME = 'request_delegation'

/** Prompt section that explains the tool and its limits. */
export const SEGMENT_PROMPT_SECTION = 'decision-routing:segment-tool'

/** Model-facing rule for the explicit segment tool. */
export const SEGMENT_TOOL_PROMPT = `After inspecting the repository and before your first implementation edit, submit your next concrete work segment with \`request_delegation\`. Choose the smallest useful unit with its own acceptance command. Keep changes that share lifecycle state together; separate independent user requirements instead of declaring the whole task as one segment.

Give goal, scope, known_facts, independence, expected_result, and acceptance. known_facts names concrete code observations and dependencies you have confirmed. independence describes which dependencies are satisfied, what still needs the parent conversation, and any shared invariant or uncertainty. Do not certify the segment as independent just to get it delegated: the Decision model judges suitability from your report. acceptance is one command the host runs from the repository root and must pass when this unit is complete.

The host asks the Decision model who executes that unit. If it keeps the unit with you, implement that unit yourself. If it delegates, the host suspends the call, a small model works in this repository, the host runs acceptance, and the tool returns the changed files and actual verification outcome. Failed changes are rolled back; then complete the unit yourself. Re-read files changed by the child before editing them.

After a unit settles, submit another candidate only when the goal, scope, dependencies, or acceptance materially change. Do not ask repeatedly about an unchanged unit, submit already implemented work, or nominate commits, cleanup, or routine final test execution. If you still lack code facts, inspect first; report uncertainties explicitly instead of inventing facts.`

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const TOOL_DESCRIPTION = 'Declare one bounded, independently verifiable work segment and let the host decide whether the parent or a '
  + 'delegated candidate executes it. Call it before starting that segment. Returns whether the segment was delegated and '
  + 'verified, or kept with you to do yourself.'

/**
 * Register the explicit segment tool and its prompt section.
 * @param ctx - plugin context; the tool mounts only where a tool registry exists.
 * @param service - mounted Decision routing service.
 * @returns the registration fiber, or undefined when no tool registry is present.
 */
export function registerSegmentTool(ctx: Context, service: DecisionRoutingService): Fiber & PromiseLike<Fiber> {
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: SEGMENT_PROMPT_SECTION,
      order: promptCtx.systemPrompt.getSectionOrder('WORK_INTENT_POLICY'),
      text: context => context.agent?.session.header.origin === 'subagent' ? '' : SEGMENT_TOOL_PROMPT,
    })
  })
  return ctx.inject(['tools'], (toolCtx) => {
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
        if (exec.agent === undefined) {
          return 'The host could not resolve the calling agent; do this work yourself now.'
        }
        const outcome = await service.requestSegment({
          agent: exec.agent,
          request: {
            goal: args.goal,
            scope: args.scope,
            knownFacts: args.known_facts,
            independence: args.independence,
            expectedResult: args.expected_result,
            acceptance: args.acceptance,
          },
          signal: exec.signal,
        })
        return outcome.message
      },
    }))
  })
}
