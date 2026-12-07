/** Parent-authored, bounded handovers for automatic execution routing. */

import { statSync } from 'node:fs'
import { isAbsolute, relative, resolve, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepRequestPreview } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, createUserMessage, type GenerateOptions, type ReasoningEffortId, type StreamChunk, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { brandString } from '@deepseek-ai/dsh-brand'
import { settleWithCancellation } from './catalog.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { 'decision-task-package': true }
}

/** Limits for one parent handover request. */
export interface TaskPackageLimits {
  readonly enabled: boolean
  readonly timeoutMs: number
  readonly goalChars: number
  readonly maxFiles: number
  readonly details?: {
    readonly instructionsCount: number
    readonly instructionChars: number
    readonly deliverableChars: number
  }
}

/** Parent-authored outcome, entry paths, and optional execution instructions. */
export interface TaskPackage {
  readonly goal: string
  readonly files: readonly string[]
  readonly instructions?: readonly string[]
  readonly deliverable?: string
}

/** Audit of a package attempt, including attempts that keep the legacy handover. */
export interface TaskPackageAudit {
  readonly source: 'parent' | 'fallback' | 'replay'
  readonly reason?: string
  readonly goalChars: number
  readonly files: readonly string[]
  readonly requestMs: number
  readonly usage?: TokenUsage
}

/**
 * Read the current step's input using the exact route's update capabilities.
 * @param capabilities - system and tool updates supported by the prepared call.
 * @returns assembled parent input before the final package instruction.
 */
export type TaskPackagePrefix = (
  capabilities: Parameters<PreStepRequestPreview>[1],
) => ReturnType<PreStepRequestPreview>

/**
 * Build the fixed request without publishing it to the parent Session.
 * @param limits - configured character and entry limits.
 * @returns the private user message.
 */
export function packageRequestMessage(limits: TaskPackageLimits): UserMessage {
  const details = limits.details
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: [
    'The host will hand your next piece of work to a smaller executor with no access to this conversation.',
    '',
    'Write the smallest handover that lets it start:',
    `- goal: ONE sentence, at most ${String(limits.goalChars)} characters, naming the outcome you want right now. Not a plan. Not steps. Not code. Not a summary of what you already did or already know. If you would list two things to do, keep only the first.`,
    `- files: 1 to ${String(limits.maxFiles)} repository-relative paths you would open next. Not every file the task touches. No directories unless you truly need all of them.`,
    ...details === undefined ? [] : [
      `- instructions: up to ${details.instructionsCount} directly actionable instructions of at most ${details.instructionChars} characters each. Identify any file or test explicitly. Use [] if the goal already tells the child how to proceed.`,
      `- deliverable: what the child should return, at most ${details.deliverableChars} characters. The child receives the original user requirements separately.`,
    ],
    '',
    'Do not explain, do not add fields, do not use markdown fences.',
    '',
    details === undefined
      ? '{"goal": "...", "files": ["..."]}'
      : '{"goal": "...", "files": ["..."], "instructions": ["..."], "deliverable": "..."}',
  ].join('\n') }] })
}

/**
 * Validate model JSON and retain only existing repository-relative entries.
 * @param text - last assembled text block, optionally fenced.
 * @param cwd - repository directory.
 * @param limits - configured size limits.
 * @returns a validated package, or undefined for invalid output.
 */
export function parseTaskPackage(text: string, cwd: string, limits: TaskPackageLimits): TaskPackage | undefined {
  let value: unknown
  try {
    value = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1'))
  } catch (_error: unknown) {
    // Invalid model JSON selects the unchanged legacy handover.
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record['goal'] !== 'string' || !Array.isArray(record['files'])
    || !record['files'].every((path: unknown) => typeof path === 'string')) return undefined
  const goal = Array.from(record['goal'].trim()).slice(0, limits.goalChars).join('')
  if (goal === '') return undefined
  const files: string[] = []
  for (const entry of record['files']) {
    const path = entry.trim()
    if (path === '' || isAbsolute(path) || win32.isAbsolute(path) || /^[A-Za-z]:/.test(path)
      || path.startsWith('..') || /^[\\/]/.test(path)) continue
    const target = resolve(cwd, path.replaceAll('\\', '/'))
    const local = relative(cwd, target)
    if (local.startsWith('..') || isAbsolute(local)) continue
    try {
      statSync(target)
    } catch (_error: unknown) {
      // Entries that no longer exist are not useful starting points.
      continue
    }
    const normalized = local.replaceAll('\\', '/')
    if (!files.includes(normalized)) files.push(normalized)
    if (files.length === limits.maxFiles) break
  }
  if (limits.details === undefined) return { goal, files }
  const { instructionsCount, instructionChars, deliverableChars } = limits.details
  const instructions = record['instructions']
  const deliverable = record['deliverable']
  if (!Array.isArray(instructions) || instructions.length > instructionsCount
    || !instructions.every((entry: unknown): entry is string =>
      typeof entry === 'string' && entry.trim() !== '' && Array.from(entry.trim()).length <= instructionChars)
    || typeof deliverable !== 'string' || deliverable.trim() === ''
    || Array.from(deliverable.trim()).length > deliverableChars) return undefined
  return { goal, files, instructions: instructions.map(entry => entry.trim()), deliverable: deliverable.trim() }
}

/** Assemble reasoning and text without requiring a text-only stream. */
async function readPackage(stream: AsyncIterable<StreamChunk>): Promise<{ text?: string; reason?: string; usage?: TokenUsage }> {
  const assembler = new BlockAssembler()
  let finished = false
  for await (const chunk of stream) {
    if (finished) return { reason: 'stream_after_finish' }
    assembler.push(chunk)
    if (chunk.type === 'finish') {
      finished = true
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') return { reason: 'stream_error' }
    }
  }
  if (!finished) return { reason: 'stream_incomplete' }
  const blocks = assembler.blocks()
  const last = blocks.findLast(block => block.type === 'text')
  const usage = assembler.usage
  return last?.type === 'text' ? { text: last.text, ...usage === undefined ? {} : { usage } }
    : { reason: blocks.some(block => block.type === 'reasoning') ? 'reasoning_only' : 'no_text' }
}

/**
 * Request one small handover on the parent's current route without Session events.
 * @param ctx - runtime with an optional LLM service.
 * @param agent - suspended parent.
 * @param limits - package configuration.
 * @param cwd - repository root used for entry validation.
 * @param parentSignal - routing cancellation.
 * @param preview - read-only input from the suspended parent's assembled step.
 * @returns the package and audit, or a reason to keep the legacy handover.
 */
export async function requestTaskPackage(
  ctx: Context, agent: Agent, limits: TaskPackageLimits, cwd: string, parentSignal: AbortSignal,
  preview?: TaskPackagePrefix,
): Promise<{ package?: TaskPackage; audit: TaskPackageAudit }> {
  const started = performance.now()
  const fallback = (reason: string): { audit: TaskPackageAudit } => ({
    audit: { source: 'fallback', reason, goalChars: 0, files: [], requestMs: performance.now() - started },
  })
  if (!limits.enabled) return fallback('disabled')
  const llm = ctx.get('llm')
  if (llm === undefined) return fallback('llm_unavailable')
  if (preview === undefined) return fallback('request_prefix_unavailable')
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(limits.timeoutMs)])
  try {
    const selection = agent.model.current()
    if (selection === undefined) return fallback('parent_model_unavailable')
    const { provider, model } = selection
    const prepared = await settleWithCancellation(llm.prepareCall(
      { provider, model, temperature: 0, maxTokens: 512 }, signal,
      (controls, info) => ({
        ...controls,
        reasoningEffort: info.reasoning?.efforts[0]?.id ?? brandString<ReasoningEffortId>('off'),
      }),
    ), signal)
    const prefix = preview(prepared)
    const options: GenerateOptions = deepFreeze({
      ...prepared.config, ...prefix,
      messages: [...prefix.messages, packageRequestMessage(limits)],
      sessionId: agent.session.id, purpose: 'decision-task-package', signal,
    })
    const response = await settleWithCancellation(readPackage(prepared.stream(options)), signal)
    if (response.text === undefined) return fallback(response.reason ?? 'no_text')
    const pkg = parseTaskPackage(response.text, cwd, limits)
    if (pkg === undefined) return fallback('invalid_json')
    return { package: pkg, audit: {
      source: 'parent', goalChars: Array.from(pkg.goal).length, files: pkg.files, requestMs: performance.now() - started,
      ...response.usage === undefined ? {} : { usage: response.usage },
    } }
  } catch (_error: unknown) {
    return fallback(signal.aborted ? parentSignal.aborted ? 'aborted' : 'timeout' : 'stream_error')
  }
}
