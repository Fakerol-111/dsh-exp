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
Call it only when the next piece of work is independent of what you are holding in this conversation, its inputs are already on disk, one command line can verify it from the repository root, and it is not already done. Pass a short package: goal, scope (comma-separated repository-relative file or directory paths you allow it to touch), facts (the entry points, code facts, source references, and unknown dependencies you already found), direction (the implementation direction and invariants to preserve), acceptance (one shell command the host runs verbatim from the repository root), and stop_if (when to stop and hand the segment back). Facts and direction are what keep the executor from repeating your investigation, so paste the concrete references instead of asking it to explore; do not write the whole patch or a design document.
The host asks the Decision model who executes the segment. If the Decision keeps it with you, you get a short message and do the work yourself. If the Decision delegates, the host suspends the call, a small model executes exactly that segment in this repository under a request, token, and time budget, and the host settles what it left on disk. A scoped change that passes acceptance is verified. A scoped change that is incomplete or fails acceptance is kept as partial_unverified, with the changed files, the acceptance result, the stop reason, and the artifact path. An out-of-scope change or a run with an unsettled tool call is archived and rolled back. Read the actual diff before you keep, repair, or revert a partial change.
Do not call it for work that needs your conversation context, for several coupled changes that must land together, for analysis no command can verify, or for a segment you have already started.`

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const TOOL_DESCRIPTION = 'Declare one bounded, independently verifiable work segment with a short package and let the host decide whether the parent or a '
  + 'delegated candidate executes it. Call it before starting that segment. Returns the host settlement: verified, partial_unverified, '
  + 'read_only_completed, no_change, or unsafe_or_unknown with the delivered answer, changed files, and check result.'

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
          description: 'Comma-separated repository-relative file or directory paths the segment may change.',
        },
        facts: {
          type: 'string',
          required: true,
          description: 'Entry points, code facts, source references, and unknown dependencies already located.',
        },
        direction: {
          type: 'string',
          required: true,
          description: 'The implementation direction and the invariants the change must preserve.',
        },
        acceptance: {
          type: 'string',
          required: true,
          description: 'One command line the host runs verbatim from the repository root; it must pass once the segment is complete.',
        },
        stop_if: {
          type: 'string',
          required: true,
          description: 'Condition under which the executor must stop and hand the segment back.',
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
            facts: args.facts,
            direction: args.direction,
            acceptance: args.acceptance,
            stopIf: args.stop_if,
          },
          signal: exec.signal,
        })
        return outcome.message
      },
    }))
  })
}
