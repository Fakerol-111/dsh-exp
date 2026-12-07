/** Owns dispatch snapshots and local records for context replay. */

import { createHash } from 'node:crypto'
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ResolvedContextExperiment } from './config.ts'
import { trajectoryRecordSchema } from './context-chunker.ts'

const capturedExecutorSchema = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  allowedTools: z.array(z.string()).readonly(),
  runtime: z.string(),
  continuation: z.enum(['legacy', 'shared_workspace']),
  maxRequests: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  plan: z.string(),
})

const snapshotSchema = z.object({
  version: z.literal(1),
  task: z.string().min(1),
  userMessages: z.array(z.string()).readonly(),
  cutSeq: z.number().int().min(-1),
  parentSessionId: z.string(),
  turn: z.number().int().positive(),
  step: z.number().int().positive(),
  package: z.object({
    goal: z.string().min(1),
    files: z.array(z.string()).readonly(),
    instructions: z.array(z.string()).readonly().optional(),
    deliverable: z.string().optional(),
  }),
  trajectory: z.array(trajectoryRecordSchema).readonly(),
  omittedRecords: z.number().int().nonnegative(),
  changedFiles: z.array(z.string()).readonly(),
  workspaceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  executor: capturedExecutorSchema,
}).refine(capture => capture.trajectory.every((record, index) =>
  record.seq <= capture.cutSeq && (capture.trajectory[index - 1]?.seq ?? -1) < record.seq
    && (record.kind !== 'tool_result' || record.callSeq < record.seq)),
{ message: 'Trajectory records must be ordered and precede the dispatch cut' })

/** Versioned inputs needed to rebuild one child's context. */
export type ContextDispatchSnapshot = z.infer<typeof snapshotSchema>

/** Executor configuration pinned while context strategies vary. */
export type CapturedExecutor = z.infer<typeof capturedExecutorSchema>

class ContextExperimentError extends HarnessError {
  constructor(code: 'CONTEXT_WORKSPACE_LIMIT' | 'CONTEXT_WORKSPACE_CHANGED' | 'CONTEXT_WORKSPACE_PATH', message: string) {
    super(message, code)
    this.name = 'ContextExperimentError'
  }
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

function workspaceDigest(
  root: string, limits: Pick<ResolvedContextExperiment, 'maxWorkspaceBytes' | 'maxWorkspaceEntries'>, copyTo?: string,
): string {
  const digest = createHash('sha256')
  let bytes = 0
  let count = 0
  const chargeBytes = (path: string, size: number): void => {
    if (bytes + size > limits.maxWorkspaceBytes) {
      throw new ContextExperimentError('CONTEXT_WORKSPACE_LIMIT', `Workspace byte allowance exceeded at ${path}`)
    }
  }
  const visit = (relativeDir: string): void => {
    const path = join(root, relativeDir)
    for (const name of readdirSync(path).sort()) {
      if (name === '.git') continue
      count += 1
      if (count > limits.maxWorkspaceEntries) {
        throw new ContextExperimentError('CONTEXT_WORKSPACE_LIMIT', 'Workspace entry allowance exceeded')
      }
      const relativePath = join(relativeDir, name)
      const from = join(root, relativePath)
      const to = copyTo === undefined ? undefined : join(copyTo, relativePath)
      const stat = lstatSync(from)
      const portablePath = relativePath.split(sep).join('/')
      if (stat.isDirectory()) {
        digest.update(JSON.stringify([portablePath, 'dir']))
        if (to !== undefined) mkdirSync(to)
        visit(relativePath)
      } else if (stat.isSymbolicLink()) {
        const link = readlinkSync(from)
        if (isAbsolute(link) || win32.isAbsolute(link) || !inside(root, resolve(path, link))) {
          throw new ContextExperimentError('CONTEXT_WORKSPACE_PATH', `Workspace link must stay inside the capture: ${relativePath}`)
        }
        digest.update(JSON.stringify([portablePath, 'link', link]))
        if (to !== undefined) symlinkSync(link, to)
      } else if (stat.isFile()) {
        chargeBytes(relativePath, stat.size)
        const content = readFileSync(from)
        chargeBytes(relativePath, content.byteLength)
        bytes += content.byteLength
        const executable = stat.mode & 0o111
        digest.update(JSON.stringify([portablePath, 'file', executable, createHash('sha256').update(content).digest('hex')]))
        if (to !== undefined) {
          writeFileSync(to, content, { flag: 'wx', mode: 0o600 })
          chmodSync(to, 0o600 | executable)
        }
      } else {
        throw new ContextExperimentError('CONTEXT_WORKSPACE_PATH', `Unsupported workspace entry: ${relativePath}`)
      }
    }
  }
  visit('')
  return digest.digest('hex')
}

/**
 * Read and validate an experiment's frozen inputs before running the profile.
 * @param path - dispatch.json produced by a capture.
 * @returns the validated replay input.
 */
export function readContextDispatch(path: string): ContextDispatchSnapshot {
  return snapshotSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/** Local artifact writer for one context construction and child dispatch. */
export class ContextExperimentRun {
  private constructor(
    readonly directory: string,
    readonly workspaceDigest: string,
    private readonly options: ResolvedContextExperiment,
  ) {}

  /**
   * Copy the dispatch workspace into a private artifact directory.
   * @param cwd - active execution workspace.
   * @param options - artifact placement and workspace limits.
   * @param expectedDigest - a replay workspace must match the captured state.
   * @returns a new run that owns the workspace copy and diagnostic files.
   */
  static capture(cwd: string, options: ResolvedContextExperiment, expectedDigest?: string): ContextExperimentRun {
    const root = realpathSync(cwd)
    const directory = resolve(options.directory)
    if (inside(root, directory)) {
      throw new ContextExperimentError('CONTEXT_WORKSPACE_PATH', 'Context experiment directory must be outside the execution workspace')
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const realDirectory = realpathSync(directory)
    if (inside(root, realDirectory)) {
      throw new ContextExperimentError('CONTEXT_WORKSPACE_PATH', 'Context experiment directory resolves inside the execution workspace')
    }
    const run = mkdtempSync(join(realDirectory, 'dispatch-'))
    try {
      const copy = join(run, 'workspace')
      mkdirSync(copy, { mode: 0o700 })
      const digest = workspaceDigest(root, options, copy)
      if (expectedDigest !== undefined && digest !== expectedDigest) {
        throw new ContextExperimentError('CONTEXT_WORKSPACE_CHANGED', 'Replay workspace differs from the captured dispatch workspace')
      }
      return new ContextExperimentRun(run, digest, options)
    } catch (error: unknown) {
      rmSync(run, { recursive: true, force: true })
      throw error
    }
  }

  /**
   * Check that the child will start from the recorded workspace.
   * @param cwd - active execution workspace.
   * @throws when a file, link, or directory changed after capture.
   */
  verifyWorkspace(cwd: string): void {
    if (workspaceDigest(realpathSync(cwd), this.options) !== this.workspaceDigest) {
      throw new ContextExperimentError('CONTEXT_WORKSPACE_CHANGED', 'Workspace changed before child dispatch')
    }
  }

  /**
   * Write one local experiment record without replacing earlier evidence.
   * @param name - record owned by this dispatch.
   * @param value - structured model, assembly, or delivery data.
   */
  write(name: 'dispatch.json' | 'selection.json' | 'delivery.json', value: unknown): void {
    writeFileSync(join(this.directory, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  }

  /**
   * Persist the exact text supplied to child activation.
   * @param text - final model-facing handover.
   */
  writePrompt(text: string): void {
    writeFileSync(join(this.directory, 'handoff.txt'), text, { mode: 0o600, flag: 'wx' })
  }
}
