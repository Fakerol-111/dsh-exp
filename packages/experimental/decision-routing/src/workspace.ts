/**
 * Workspace snapshots shared by the delegation controller and the checkpoint
 * settlement mechanism: one file-content map, the changes between two maps, and
 * a stable digest of a whole tree.
 *
 * @module @deepseek-ai/dsh-decision-routing/workspace
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Directories a workspace snapshot never descends into. */
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'])
/** File suffixes a workspace snapshot never reads. */
const IGNORED_SUFFIXES = ['.pyc', '.pyo']

/** One file's bytes and digest at snapshot time. */
export interface FileState {
  readonly content: Buffer
  readonly hash: string
}

/** One whole-tree snapshot keyed by repository-relative POSIX path. */
export type FileSnapshot = ReadonlyMap<string, FileState>

/** One file that differs between two snapshots. */
export interface FileChange {
  readonly path: string
  readonly before: FileState | undefined
  readonly after: FileState | undefined
}

/**
 * Snapshot every regular file under one root.
 * @param root - directory to walk.
 * @param prefix - repository-relative prefix accumulated by recursion.
 * @returns the file map, empty when the root does not exist.
 */
export function snapshot(root: string, prefix = ''): Map<string, FileState> {
  const files = new Map<string, FileState>()
  if (!existsSync(root)) return files
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue
    if (entry.isFile() && IGNORED_SUFFIXES.some(suffix => entry.name.endsWith(suffix))) continue
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const fullPath = join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [childPath, state] of snapshot(fullPath, path)) files.set(childPath, state)
    } else if (entry.isFile()) {
      const content = readFileSync(fullPath)
      files.set(path, { content, hash: createHash('sha256').update(content).digest('hex') })
    }
  }
  return files
}

/**
 * Every path whose content differs between two snapshots.
 * @param before - snapshot taken first.
 * @param after - snapshot taken later.
 * @returns changes sorted by path.
 */
export function changedSet(before: FileSnapshot, after: FileSnapshot): FileChange[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  return paths.flatMap((path) => {
    const oldState = before.get(path)
    const newState = after.get(path)
    return oldState?.hash === newState?.hash ? [] : [{ path, before: oldState, after: newState }]
  })
}

/**
 * One digest over every path and content digest in a snapshot.
 *
 * Two snapshots with the same digest have the same tree for every file this
 * module reads, so a host check covering the same tree need not run twice.
 * @param files - snapshot to digest.
 * @returns the tree digest.
 */
export function treeDigest(files: FileSnapshot): string {
  const ordered = [...files].sort(([left], [right]) => left.localeCompare(right))
  const hash = createHash('sha256')
  for (const [path, state] of ordered) hash.update(`${path}\0${state.hash}\n`)
  return hash.digest('hex')
}
