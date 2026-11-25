/**
 * Parent-Agent work-intent guidance for the experimental Decision routing mode.
 *
 * The section is registered only while the Agent Loop stage is enabled and is
 * empty for subagent sessions, so delegated children never receive parent-only
 * routing guidance in their system prompt.
 *
 * @module @deepseek-ai/dsh-decision-routing/prompt
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Prompt section that carries the parent Agent's work-intent rule. */
export const WORK_INTENT_SECTION = 'decision-routing:work-intent'

/** Model-facing rule for declaring a short, concrete next-work intent. */
export const WORK_INTENT_PROMPT = `Before a group of related tool calls, state your work intent for the next piece of work in one short user-facing line:
Work intent: goal <specific problem this work solves>; scope <code areas you will inspect or change, or "unknown">; expected result <analysis, patch, or verification>; acceptance <one exact command line, or "unknown">.
Declare it once before the group, not before every call. Describe only the next piece of work, not the whole task: when the task contains several independent problems, declare the first one only, and declare the next after that segment finishes. Update the intent when new evidence changes the plan or the work stage. Write "unknown" for a field you cannot know yet instead of inventing it. This is task intent for the user, not hidden reasoning. Do not claim the intent is complete, a test has passed, or a problem is located without matching evidence.
The acceptance value is a command line the host runs verbatim from the repository root, so it must be only that command: no backticks, no quotes around it, no trailing period, and no words such as "run" or "then". The command must pass once this segment is complete; it must not be a test that is expected to stay failing. If this segment only produces analysis, a diagnosis, or a failing reproduction, write acceptance unknown, because the host cannot verify such a segment. For example, end the line with: acceptance .\\runtests.cmd astropy/table/tests/test_table.py
When a delegated segment completes, the host delivers exactly one completion message in your next request. Treat it as final: do not wait for another message, do not look for a patch, do not look for the subagent, and do not run any apply command. Use the reported file changes as already applied. Files listed there changed on disk and anything you read earlier from them is stale — re-read before editing. If the message reports failure and rollback, do that work yourself now.`

/**
 * Resolve the section text for one assembly.
 * @param origin - the assembling Session's recorded origin.
 * @returns the parent rule, or empty text for a subagent session.
 */
export function workIntentText(origin: 'subagent' | undefined): string {
  return origin === 'subagent' ? '' : WORK_INTENT_PROMPT
}

/**
 * Register the parent work-intent section on the composition's prompt registry.
 * Loader siblings mount concurrently, so this waits for the optional registry
 * and re-registers if it is replaced. A composition without a prompt registry
 * keeps its own prompt unchanged.
 * @param ctx - plugin context that may carry the system-prompt service.
 * @returns the registration fiber; awaiting it settles once loading finished.
 */
export function registerWorkIntentPrompt(ctx: Context): Fiber & PromiseLike<Fiber> {
  return ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: WORK_INTENT_SECTION,
      order: promptCtx.systemPrompt.getSectionOrder('WORK_INTENT_POLICY'),
      text: context => workIntentText(context.agent?.session.header.origin),
    })
  })
}
