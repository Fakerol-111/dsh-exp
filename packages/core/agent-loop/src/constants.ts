/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/**
 * Default maximum same-step regenerations after a response whose tool calls
 * could not run (invalid argument JSON, or a call cut off by the output limit).
 * Two feeds one correction back and leaves one more for a shorter re-issue.
 */
export const DEFAULT_MAX_TOOL_CALL_RECOVERIES = 2
