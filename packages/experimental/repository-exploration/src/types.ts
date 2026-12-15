/** Data passed between the exploration engine, host I/O, and native decisions. */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Opaque identity joining one audit directory and its durable Session records. */
export type ExplorationRunId = Branded<'RepositoryExplorationRunId'>

/** Explicit deployment limits; batches page the inventory without deleting deferred objects. */
export interface ExplorationLimits {
  /** Main-agent delivery format. Both modes retain the same native exploration. */
  handoffMode: 'source' | 'locations'
  /** Native model identifier included when measuring the complete request envelope. */
  model: string
  /** Maximum parallel native requests and source-cache loads within one stage. */
  concurrency: number
  /** Maximum candidate objects sharing one request, with one Choice per object. */
  batchObjects: number
  /** Inclusive UTF-8 byte cap on the complete native JSON request. */
  maxRequestBytes: number
  /** Inclusive byte cap on one complete source-file read. */
  maxFileBytes: number
  /** Byte cap on accepted source observations retained in the per-run cache. */
  maxSourceBytes: number
  /** Inclusive UTF-8 byte cap on a whole-line source block. */
  maxChunkBytes: number
  /** Inclusive UTF-8 byte cap on the complete main-model context. */
  maxHandoffBytes: number
  /** Byte cap on location-index headings and entries inside the handoff envelope. */
  maxHandoffIndexBytes: number
  /** Maximum inspected filesystem entries before returning a partial inventory. */
  maxInventoryEntries: number
  /** Maximum original lines in each project profile or file preview. */
  previewLines: number
  /** Directory depth whose child lists enter the common request context. */
  treeDepth: number
  /** Separate upper bounds for directory expansion rounds and file-relation rounds. */
  maxRounds: number
  /** Directory basenames excluded wherever they occur in the inventory. */
  excludedDirectoryNames: string[]
  /** Case-insensitive regular expressions excluding repository-relative file paths. */
  protectedFilePatterns: string[]
}

/** One direct directory child, without file contents. */
export interface RepositoryEntry { name: string; kind: 'directory' | 'file' | 'other'; bytes: number | null }

/** Host I/O always operates relative to one fixed repository root. */
export interface ExplorationIO {
  list(path: string, signal: AbortSignal): Promise<readonly RepositoryEntry[]>
  read(path: string, maxBytes: number, signal: AbortSignal): Promise<string>
  diff(signal: AbortSignal): Promise<{ text: string; status: string; complete: boolean; error: string | null }>
}

/** A native Choice, independently evaluated against shared state. */
export interface Question {
  type: 'choice'
  name: string
  instructions: string
  choices: readonly { value: string; description: string }[]
}

/** Native result retains service/model metadata and unknown usage explicitly. */
export interface DecisionResult {
  ok: boolean
  answers: Readonly<Record<string, { choice: string; probability: number | null }>>
  inputTokens: number | null
  model: string | null
  error: string | null
}

/** Exact shared state plus independently named questions. */
export type Decide = (
  state: Record<string, unknown>, questions: readonly Question[], signal: AbortSignal, stage: string,
) => Promise<DecisionResult>

/** Ordered facts retained as JSON and optionally Session plugin records. */
export type Trace = (kind: string, data: Record<string, unknown>) => void

/** Actual source block from a successful host read. */
export interface SourceBlock {
  id: string
  fileId: string
  path: string
  startLine: number
  endLine: number
  totalLines: number
  source: string
}

/** Primary use selected in one handoff Choice for a source range. */
export type SourceRole = 'modify' | 'context' | 'test'

/** Selected location with lexical declaration names from the observed file. */
export interface SourceLocation {
  path: string
  startLine: number
  endLine: number
  role: SourceRole
  symbols: readonly string[]
}

/** Final handoff and analysis counters, including unfulfilled selections. */
export interface ExplorationResult {
  handoffMode: ExplorationLimits['handoffMode']
  status: 'complete' | 'partial'
  stopReason: string
  context: string
  selected: readonly (SourceBlock & { role: SourceRole })[]
  locations: readonly SourceLocation[]
  omittedFromIndex: readonly string[]
  deferred: readonly string[]
  unresolved: readonly string[]
  omittedFromHandoff: readonly string[]
  stats: {
    inventoryFiles: number
    inventoryDirectories: number
    loadedFiles: number
    loadedBytes: number
    sourceBlocksSent: number
    sourceFragmentsSent: number
    uniqueSourceLinesSent: number
    uniqueFullSourceLinesSent: number
    repeatedSourceLinesSent: number
    sourceBytesSent: number
    uniqueSourceFilesSent: number
    handoffBytes: number
    locatedRanges: number
    indexedRanges: number
    jevRequests: number
    jevQuestions: number
    jevInputTokens: number | null
    selectedFiles: number
    selectedLines: number
    elapsedMs: number
  }
}
