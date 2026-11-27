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
export const SEGMENT_TOOL_PROMPT = `To route one bounded piece of work, call \`${SEGMENT_TOOL_NAME}\` before you start it instead of doing it yourself.

Call it only when the next piece of work is independent of what you are holding in this conversation, its inputs are already on disk, one command line can verify it from the repository root, and it is not already done. Give goal, scope, expected_result, and acceptance; acceptance is one shell command the host runs verbatim from the repository root.

The host asks the Decision model who executes the segment. If the Decision keeps it with you, you get a short message and do the work yourself. If the Decision delegates, the host suspends the call, a small model executes exactly that segment in this repository, the host runs the acceptance command, and the result reports the changed files and the verification outcome. A segment that fails verification is rolled back; then do the work yourself.

Do not call it for work that needs your conversation context, for several coupled changes that must land together, for analysis no command can verify, or for a segment you have already started.`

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
