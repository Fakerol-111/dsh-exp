/**
 * Structural tool-call metadata shared by the Session signal tracker and the
 * host-triggered execution routing.
 *
 * Only facts a tool's own schema states are read: the declared target path
 * arguments, the multi-path argument list, the patch header paths, and a
 * structured subcommand token. A shell command body, a file's content, a patch
 * body, a search pattern, and the remaining arguments never leave this module.
 *
 * @module @deepseek-ai/dsh-decision-routing/tool-meta
 */

import { isAbsolute, relative, win32 } from 'node:path'

/** Argument keys a tool uses to name one target path. */
const SINGLE_PATH_KEYS = ['path', 'file_path', 'filePath'] as const

/** Argument key a tool uses to name several target paths at once. */
const MULTI_PATH_KEY = 'paths'

/** Argument keys that carry a structured subcommand of a non-shell tool. */
const OPERATION_KEYS = ['command', 'subcommand'] as const

/** Tools whose `command` argument is a shell script, never a subcommand. */
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'sh'])

/** A subcommand token cannot be a command line; this bounds it to one identifier. */
const OPERATION_PATTERN = /^[A-Za-z][\w-]{0,31}$/u

/** Paths a patch tool names inside its own patch text. */
const PATCH_PATH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu

/** Most paths one call may contribute to a state. */
export const MAX_TOOL_PATHS = 8

/** Longest path one call may contribute to a state. */
export const MAX_TOOL_PATH_CHARS = 240

/** Narrow one JSON value to a record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Workspace-relative POSIX path for Decision input, bounded in length.
 * @param cwd - the Session's workspace root, when one was recorded.
 * @param path - absolute or already relative path from a tool call or result.
 * @returns the bounded POSIX path used in Decision input and scope checks.
 */
export function workspaceRelative(cwd: string | undefined, path: string): string {
  let target = path
  if (cwd !== undefined && cwd !== '') {
    if (win32.isAbsolute(cwd) && win32.isAbsolute(path) && !cwd.startsWith('/')) {
      target = win32.relative(cwd, path)
    } else if (isAbsolute(path) && isAbsolute(cwd)) {
      target = relative(cwd, path)
    }
  }
  const normalized = target.replaceAll('\\', '/')
  return (normalized === '..' || normalized.startsWith('../') ? path.replaceAll('\\', '/') : normalized).slice(0, MAX_TOOL_PATH_CHARS)
}

/**
 * Read the target paths one tool call names in its own arguments.
 *
 * A single-path argument becomes one entry, a `paths` list keeps its order, and
 * a patch's declared file headers contribute their paths. The result is
 * deduplicated and bounded; when the tool names no path the result is empty
 * rather than an invented target.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param tool - registered tool name.
 * @param args - parsed call arguments.
 * @returns unique repository-relative paths, in argument order.
 */
export function toolPaths(cwd: string | undefined, tool: string, args: unknown): readonly string[] {
  const record = isRecord(args) ? args : undefined
  if (record === undefined) return []
  const paths: string[] = []
  for (const key of SINGLE_PATH_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') paths.push(workspaceRelative(cwd, value.trim()))
  }
  const many = record[MULTI_PATH_KEY]
  if (Array.isArray(many)) {
    for (const value of many) {
      if (typeof value === 'string' && value.trim() !== '') paths.push(workspaceRelative(cwd, value.trim()))
    }
  }
  if (paths.length === 0 && tool === 'apply_patch') {
    const patch = record['patch'] ?? record['input']
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(PATCH_PATH)) {
        const named = match[1]
        if (named !== undefined && named.trim() !== '') paths.push(workspaceRelative(cwd, named.trim()))
      }
    }
  }
  return [...new Set(paths)].slice(0, MAX_TOOL_PATHS)
}

/**
 * Read the structured subcommand one tool call declares, if it declares one.
 *
 * Only a non-shell tool's own `command` or `subcommand` token is accepted. A
 * shell command body, a free-form string, and a semantic label inferred by the
 * host are all rejected: the field states the tool's operation or it is absent.
 * @param tool - registered tool name.
 * @param args - parsed call arguments.
 * @returns the declared subcommand, or undefined when the call declares none.
 */
export function toolOperation(tool: string, args: unknown): string | undefined {
  if (SHELL_TOOLS.has(tool)) return undefined
  const record = isRecord(args) ? args : undefined
  if (record === undefined) return undefined
  for (const key of OPERATION_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && OPERATION_PATTERN.test(value)) return value
  }
  return undefined
}
