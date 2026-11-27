/**
 * Evidence-based candidate work segments, derived from the parent Agent's own
 * tool activity instead of from a work-intent statement it wrote.
 *
 * The generator reads only durable Session events that happened at or before
 * the step it proposes in: which files were read, which search patterns matched
 * which files, and which shell checks ran with what pass/fail counts. It keeps
 * each fact's step and tool call id, so a candidate can be audited against the
 * trajectory, and it never reads future events, the final patch, or hidden
 * scoring.
 *
 * A candidate is a proposal, never a decision:
 *
 * - it names a file scope, the evidence behind it, the relations the host could
 *   verify, the relations only observed as co-occurrence, and the unknowns;
 * - it leaves the behavior goal to the parent, which confirms or corrects the
 *   rest through the existing segment tool;
 * - the native Decision still chooses who executes, with its criteria unchanged.
 *
 * Triggering parameters (`windowSteps`, `minFiles`, `maxProposals`,
 * `requireFailingCheck`) decide *when* a candidate may be proposed. They never
 * choose an executor, score suitability, or act as a success probability.
 *
 * @module @deepseek-ai/dsh-decision-routing/candidate
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path'
import { createDeveloperMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ResolvedCandidateConfig } from './config.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'decision-candidate': { kind: 'decision-candidate' }
  }
}

/** Lifecycle of one host-derived candidate. */
export type CandidateStatus = 'proposed' | 'confirmed' | 'delegated' | 'kept' | 'rejected' | 'expired'

/** Evidence kinds a candidate may cite. */
export type CandidateBasisKind = 'read' | 'search' | 'check'

/** One cited observation with its trajectory coordinates. */
export interface CandidateBasis {
  readonly kind: CandidateBasisKind
  /** Turn the observation belongs to. */
  readonly turn: number
  /** Step whose tool batch produced it. */
  readonly step: number
  /** Durable tool call id the host read it from. */
  readonly toolCallId: string
  /** Workspace-relative path for a read or search hit; never file content. */
  readonly path?: string
  /** Search pattern for a `grep` observation, bounded in length. */
  readonly pattern?: string
  /** Shell command classified as a check, bounded in length. */
  readonly command?: string
  /** Passed test count the result reported, when it could be parsed. */
  readonly passed?: number
  /** Failed test count the result reported, when it could be parsed. */
  readonly failed?: number
  /** For a check: whether its command exited successfully. */
  readonly ok?: boolean
}

/** A relation the host verified by reading the files' own import statements. */
export interface CandidateRelation {
  readonly from: string
  readonly to: string
  /** A direct import, or two files that import the same module under their common directory. */
  readonly kind: 'import' | 'shared-import'
  /** Shared module for a `shared-import` relation. */
  readonly via?: string
}

/** One candidate as the host holds it. */
export interface CandidateRecord {
  /** Stable id the parent passes back, e.g. `seg-1`. */
  readonly id: string
  /** Turn the candidate was derived in. */
  readonly turn: number
  /** Step whose completed batch made the candidate ripe. */
  readonly proposalStep: number
  /** Files the evidence locates, bounded to six, workspace-relative POSIX paths. */
  readonly scope: readonly string[]
  /** Evidence citations, newest last. */
  readonly basis: readonly CandidateBasis[]
  /** Import edges the host verified among scope files. */
  readonly observedRelations: readonly CandidateRelation[]
  /** Scope files tied to the rest only by appearing in the same batch. */
  readonly weakRelations: readonly string[]
  /** Named unknowns: search hits never read, scope files only searched, edits outside scope. */
  readonly unknownDependencies: readonly string[]
  /** Checks observed passing in the same window, which the segment must not break. */
  readonly invariants: readonly string[]
  /** One observed failing check the host can re-run as acceptance. */
  readonly acceptance: string
  /** The failing check's own citation. */
  readonly acceptanceBasis: CandidateBasis
  /** Hash of scope, acceptance, and cited evidence; identical evidence never re-proposes. */
  readonly fingerprint: string
  /** Current lifecycle status. */
  readonly status: CandidateStatus
  /** Why the candidate expired or was rejected. */
  readonly reason?: string
  /** One-sentence goal the parent added when it confirmed the candidate. */
  readonly parentGoal?: string
}

/** Host fact folded from one tool call or result. */
type CandidateFact = CandidateBasis

/** A mutation fact, used only to detect that the candidate's target is already being edited. */
interface MutationFact {
  readonly turn: number
  readonly step: number
  readonly path?: string
}

/** A tool call whose result has not arrived yet. */
interface PendingCall {
  readonly tool: string
  readonly path?: string
  /** Paths one `apply_patch` call names; a single-file tool leaves this absent. */
  readonly paths?: readonly string[]
  readonly pattern?: string
  readonly command?: string
  /** Job id one `job_output` call reads. */
  readonly jobId?: string
  readonly mutates: boolean
}

/** A check the parent launched in the background, waiting for its output tool. */
interface PendingJob {
  readonly command: string
  readonly turn: number
  readonly step: number
  readonly toolCallId: string
}

/** Per-Session candidate state. */
interface SessionEvidence {
  turn: number
  step: number
  facts: CandidateFact[]
  mutations: MutationFact[]
  calls: Map<string, PendingCall>
  /** Background checks the parent launched, by job id, until their output arrives. */
  jobs: Map<string, PendingJob>
  candidates: MutableCandidate[]
  proposals: number
  lastFingerprint: string | undefined
  pending: { readonly turn: number; readonly step: number; readonly record: CandidateRecord } | undefined
}

/** Mutable internal copy of one candidate record. */
type MutableCandidate = { -readonly [K in keyof CandidateRecord]: CandidateRecord[K] }

/** Tool names whose call changes file contents; reads never count as changes. */
const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/** File extensions whose import statements the host inspects for verified relations. */
const SOURCE_SUFFIXES = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java']

/** Largest source file the host reads while verifying import relations. */
const MAX_RELATION_BYTES = 400_000

/** A shell invocation that counts as a check: a known runner, a node script, or a check-named script. */
const CHECK_COMMAND = new RegExp([
  String.raw`(?:^|[\s;&|])(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test`,
  String.raw`|vitest|jest|pytest|python\s+-m\s+unittest|npx\s+\S+)\b`,
  String.raw`|\bnode\s+[^\s-]\S*\.(?:mjs|cjs|js)\b`,
  String.raw`|\b[\w.-]*(?:check|test|spec|verify)[\w.-]*\.(?:mjs|cjs|js|ts|py|sh)\b`,
].join(''), 'iu')

/** A check command the host can run verbatim as one line; anything compound is not acceptance. */
const RUNNABLE_COMMAND = /^[^;；|&\n\r]+$/u

/** Test summary counts, matching the runner forms the session tracker already understands. */
const PASSED_COUNT = /(?:^# pass (\d+)$)|(?:(\d+)\s+passing\b)|(?:Tests:\s*(\d+) passed\b)|(?:(\d+) passed\b)/imu
const FAILED_COUNT = /(?:^# fail (\d+)$)|(?:(\d+)\s+failing\b)|(?:Tests:\s*\d+ passed,\s*(\d+) failed\b)|(?:(\d+) failed\b)/imu

/** Empty per-Session evidence. */
function emptyEvidence(): SessionEvidence {
  return {
    turn: 0,
    step: 0,
    facts: [],
    mutations: [],
    calls: new Map(),
    jobs: new Map(),
    candidates: [],
    proposals: 0,
    lastFingerprint: undefined,
    pending: undefined,
  }
}

/** Parse a tool-call argument object without retaining it. */
function argumentObject(argumentsText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsText)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** First declared path-like argument of a file tool. */
function filePathOf(tool: string, args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined
  if (!['write', 'edit', 'apply_patch', 'read'].includes(tool)) return undefined
  for (const key of ['path', 'file_path', 'filePath']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/** Workspace-relative POSIX path, bounded in length. */
function workspaceRelative(session: Session, path: string): string {
  const cwd = session.header.cwd
  const normalized = (cwd === undefined || cwd === '' || !isAbsolute(path) ? path : relative(cwd, path))
    .replaceAll('\\', '/')
  return (normalized.startsWith('../') ? path.replaceAll('\\', '/') : normalized).slice(0, 240)
}

/** Paths an `apply_patch` header block names, bounded. */
function patchPaths(input: unknown): readonly string[] | undefined {
  if (typeof input !== 'string') return undefined
  const paths = [...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)]
    .map(match => match[1]?.trim())
    .filter((value): value is string => value !== undefined && value !== '')
    .slice(0, 8)
  return paths.length === 0 ? undefined : paths
}

/** A check observed passing: counts were parsed and reported no failure. */
function isPassingCheck(fact: CandidateFact): fact is CandidateFact & { passed: number } {
  return fact.kind === 'check' && fact.passed !== undefined && (fact.failed ?? 0) === 0
}

/** Number of a captured count group. */
function countOf(match: RegExpExecArray | null): number | undefined {
  if (match === null) return undefined
  for (let index = 1; index < match.length; index += 1) {
    const value = match[index]
    if (value !== undefined) return Number(value)
  }
  return undefined
}

/** Paths a `grep` result groups its matches under. */
export function searchHitPaths(text: string, limit = 8): string[] {
  const lines = text.split(/\r?\n/)
  const paths: string[] = []
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = (lines[index] ?? '').trimEnd()
    if (!line.endsWith(':') || line.startsWith('Line ') || line.startsWith('Found ')) continue
    if (!/^Line \d+:/.test((lines[index + 1] ?? '').trimStart())) continue
    paths.push(line.slice(0, -1).slice(0, 240))
    if (paths.length >= limit) break
  }
  return [...new Set(paths)]
}

/** The host's derivation result for one completed batch. */
export type CandidateDerivation =
  | {
    readonly kind: 'proposed'
    readonly scope: string[]
    readonly basis: CandidateBasis[]
    readonly invariants: string[]
    readonly unknownDependencies: string[]
    readonly acceptance: CandidateBasis
    readonly fingerprint: string
    readonly relations: readonly CandidateRelation[]
    readonly weak: string[]
  }
  | { readonly kind: 'suppressed'; readonly reason: string }

/** What one completed batch makes available for clustering into a candidate. */
export type CandidateTrigger =
  | {
    /** A recent check the host can re-run as acceptance. */
    readonly acceptance: CandidateBasis
    /** Checks observed passing in the same window. */
    readonly invariants: readonly string[]
    /** Every file the turn has located so far, oldest first. */
    readonly located: readonly string[]
    readonly kind: 'ready'
  }
  | { readonly kind: 'suppressed'; readonly reason: string }

/** One component of related source files and its verified edges. */
export interface CandidateCluster {
  readonly scope: readonly string[]
  readonly relations: readonly CandidateRelation[]
  /** Scope files with no verified edge to the rest. */
  readonly weak: readonly string[]
}

/** Facts one derivation reads; all of them already happened. */
export interface DerivationInput {
  readonly turn: number
  readonly step: number
  readonly facts: readonly CandidateFact[]
  readonly mutations: readonly MutationFact[]
  readonly changedFiles: readonly string[]
  readonly windowSteps: number
  readonly minFiles: number
  readonly requireFailingCheck: boolean
}

/** One suppressed trigger, for the audit line. */
function suppressed(reason: string): CandidateTrigger {
  return { kind: 'suppressed', reason }
}

/**
 * Decide whether one completed batch can trigger a candidate. Pure: it reads
 * only facts at or before `step`, and only the recent window can supply the
 * acceptance check, so a proposal is always backed by a freshly observed
 * command rather than a stale one.
 * @param input - the completed batch's bounded facts and generation parameters.
 * @returns the acceptance and located files, or the reason nothing is ripe.
 */
export function deriveTrigger(input: DerivationInput): CandidateTrigger {
  const facts = input.facts.filter(fact => fact.turn === input.turn && fact.step <= input.step)
  const located = [...new Set(facts.flatMap(fact => fact.path === undefined ? [] : [fact.path]))]
  if (located.length < input.minFiles) return suppressed('evidence_too_thin')
  const window = facts.filter(fact => fact.step > input.step - input.windowSteps)
  const checks = window.filter((fact): fact is CandidateFact & { command: string } =>
    fact.kind === 'check' && fact.command !== undefined && RUNNABLE_COMMAND.test(fact.command))
  // An observed check counts as failing either because it reported failed
  // tests or because its command exited non-zero; the host only needs an entry
  // it can re-run after the segment, never a claim about what it proves.
  const failing = checks.filter(fact => (fact.failed ?? 0) > 0 || fact.ok === false)
  const acceptance = failing.at(-1) ?? (input.requireFailingCheck ? undefined : checks.at(-1))
  if (acceptance === undefined) {
    return suppressed(input.requireFailingCheck ? 'no_failing_check' : 'no_observed_check')
  }
  const invariants = [...new Map(checks
    .filter(fact => fact.command !== acceptance.command && isPassingCheck(fact))
    .map(fact => [fact.command, fact])).values()]
    .slice(-2)
    .map(fact => '\`' + fact.command + '\` 在 step ' + String(fact.step) + ' 通过'
      + (fact.passed === undefined ? '' : '（' + String(fact.passed) + ' 项通过）'))
  return { kind: 'ready', acceptance, invariants, located }
}

/** Repository-relative files one source file imports, resolved on disk. */
function resolveImports(cwd: string | undefined, path: string): Set<string> {
  const targets = new Set<string>()
  if (cwd === undefined || !SOURCE_SUFFIXES.some(suffix => path.endsWith(suffix))) return targets
  const absolute = resolve(cwd, path)
  if (!absolute.startsWith(resolve(cwd)) || !existsSync(absolute)) return targets
  let text: string
  try {
    if (statSync(absolute).size > MAX_RELATION_BYTES) return targets
    text = readFileSync(absolute, 'utf8')
  } catch {
    return targets
  }
  const base = dirname(path)
  for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"`](\.{1,2}\/[^'"`]+)['"`]/gu)) {
    const specifier = match[1]
    if (specifier === undefined) continue
    // TypeScript source imports the emitted `.js` specifier, so a specifier may
    // name a file that only exists as `.ts`; try the source forms as well.
    const withoutJs = specifier.replace(/\.(?:js|jsx|mjs|cjs)$/u, '')
    const candidates = [
      specifier, withoutJs,
      `${withoutJs}.ts`, `${withoutJs}.tsx`, `${withoutJs}.js`, `${withoutJs}.jsx`,
      `${withoutJs}/index.ts`, `${withoutJs}/index.js`,
    ].map(value => posix.normalize(posix.join(base, value)))
    const found = candidates.find(value => value !== path && existsSync(resolve(cwd, value)))
    if (found !== undefined) targets.add(found)
  }
  return targets
}

/** Deepest directory both paths share. */
function commonDir(left: string, right: string): string {
  const leftParts = dirname(left).split('/')
  const rightParts = dirname(right).split('/')
  const shared: string[] = []
  for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index += 1) {
    if (leftParts[index] !== rightParts[index]) break
    shared.push(leftParts[index] as string)
  }
  return shared.join('/')
}

/** Whether a resolved import lies under the directory two located files share. */
function isUnder(directory: string, path: string): boolean {
  return directory === '' || directory === '.' || path === directory || path.startsWith(`${directory}/`)
}

/**
 * Read the located source files and return their import relations plus the
 * connected components. Two files relate when one imports the other, or when
 * both import the same file under their own common directory. Every edge comes
 * from the files' own import statements; co-occurrence never creates one.
 * @param cwd - repository root the paths are relative to.
 * @param paths - located files, oldest first; only the newest are read.
 * @returns verified relations and connected components, largest first.
 */
export function sourceGraph(
  cwd: string | undefined,
  paths: readonly string[],
): { readonly relations: CandidateRelation[]; readonly components: string[][] } {
  // Only real source files take part: a test file or a search that named a
  // directory is evidence for the proposal, never implementation scope.
  const usable = [...new Map(paths.map((path, index) => [path, index])).entries()]
    .sort((left, right) => left[1] - right[1])
    .map(([path]) => path)
    .filter(path => SOURCE_SUFFIXES.some(suffix => path.endsWith(suffix)))
    .filter(path => !isTestPath(path))
    .filter((path) => {
      if (cwd === undefined) return false
      const absolute = resolve(cwd, path)
      return absolute.startsWith(resolve(cwd)) && existsSync(absolute) && statSync(absolute).isFile()
    })
  const pool = usable.slice(-40)
  const imports = new Map<string, Set<string>>(pool.map(path => [path, resolveImports(cwd, path)]))
  const relations: CandidateRelation[] = []
  const direct: CandidateRelation[] = []
  for (let left = 0; left < pool.length; left += 1) {
    for (let right = left + 1; right < pool.length; right += 1) {
      const from = pool[left]
      const to = pool[right]
      if (from === undefined || to === undefined) continue
      const fromImports = imports.get(from) ?? new Set<string>()
      const toImports = imports.get(to) ?? new Set<string>()
      if (fromImports.has(to)) {
        relations.push({ from, to, kind: 'import' })
        direct.push({ from, to, kind: 'import' })
        continue
      }
      if (toImports.has(from)) {
        relations.push({ from: to, to: from, kind: 'import' })
        direct.push({ from: to, to: from, kind: 'import' })
        continue
      }
      const directory = commonDir(from, to)
      const via = [...fromImports].find(target => toImports.has(target) && isUnder(directory, target))
      if (via !== undefined) relations.push({ from, to, kind: 'shared-import', via })
    }
  }
  // Components follow direct imports only: a shared module explains why two
  // files belong together, but it must not chain them through every consumer of
  // a generic utility into one cluster.
  const parent = new Map<string, string>(pool.map(path => [path, path]))
  const find = (path: string): string => {
    let current = path
    while (parent.get(current) !== current) current = parent.get(current) ?? current
    return current
  }
  for (const edge of direct) {
    const left = find(edge.from)
    const right = find(edge.to)
    if (left !== right) parent.set(left, right)
  }
  const groups = new Map<string, string[]>()
  for (const path of pool) {
    const root = find(path)
    groups.set(root, [...groups.get(root) ?? [], path])
  }
  const components = [...groups.values()].sort((left, right) => right.length - left.length)
  return { relations, components }
}

/** Whether a path lies in a test directory. */
function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__|spec|e2e)\//u.test(path)
}

/** Read counts and last-read step per located path, in the current turn. */
function readProfile(facts: readonly CandidateFact[]): Map<string, { count: number; last: number }> {
  const profile = new Map<string, { count: number; last: number }>()
  for (const fact of facts) {
    if (fact.kind !== 'read' || fact.path === undefined) continue
    const entry = profile.get(fact.path) ?? { count: 0, last: 0 }
    profile.set(fact.path, { count: entry.count + 1, last: Math.max(entry.last, fact.step) })
  }
  return profile
}

/**
 * Pick the candidate's file set around the file the parent returned to most.
 *
 * The anchor is the located source file with the most reads in the turn (a tie
 * goes to the most recently read one). Its cluster is that file plus the
 * located files a verified import or a shared import under their common
 * directory relates it to. Local by construction: a generic module cannot pull
 * the whole repository into one cluster, because only the anchor's own
 * neighbours join.
 * @param input - turn facts, the changed-path predicate, and generation parameters.
 * @returns the chosen cluster, or the reason none qualifies.
 */
export function clusterFor(input: {
  readonly cwd: string | undefined
  readonly facts: readonly CandidateFact[]
  readonly located: readonly string[]
  readonly minFiles: number
  readonly changed: (path: string) => boolean
}): CandidateCluster | { readonly reason: string } {
  const profile = readProfile(input.facts)
  // A file the parent only found through a search is evidence, not scope: it
  // joins a candidate only after the parent has actually read it.
  const readPaths = new Set(input.facts.filter(fact => fact.kind === 'read' && fact.path !== undefined)
    .map(fact => fact.path as string))
  const graph = sourceGraph(input.cwd, input.located.filter(path => readPaths.has(path)))
  const pool = new Set(graph.components.flat())
  const anchor = [...pool]
    .filter(path => (profile.get(path)?.count ?? 0) > 0)
    .sort((left, right) => {
      const leftProfile = profile.get(left) ?? { count: 0, last: 0 }
      const rightProfile = profile.get(right) ?? { count: 0, last: 0 }
      return rightProfile.count - leftProfile.count
        || rightProfile.last - leftProfile.last
        || left.localeCompare(right)
    })[0]
  if (anchor === undefined) return { reason: 'no_related_cluster' }
  const neighbours = new Set<string>()
  for (const edge of graph.relations) {
    if (edge.from === anchor) neighbours.add(edge.to)
    else if (edge.to === anchor) neighbours.add(edge.from)
  }
  const order = new Map(input.located.map((path, index) => [path, index]))
  const scope = [anchor, ...[...neighbours].sort((left, right) => (order.get(right) ?? 0) - (order.get(left) ?? 0))]
    .slice(0, 6)
  // One expansion step: a file that relates to at least two members is part of
  // the same local module, while a file that merely shares one utility is not.
  const related = (path: string, member: string): boolean => graph.relations.some(edge =>
    (edge.from === path && edge.to === member) || (edge.to === path && edge.from === member))
  for (const path of pool) {
    if (scope.length >= 6) break
    if (scope.includes(path)) continue
    const links = scope.filter(member => related(path, member)).length
    if (links >= 2) scope.push(path)
  }
  if (scope.length < input.minFiles) return { reason: 'no_related_cluster' }
  if (scope.some(input.changed)) return { reason: 'scope_already_changed' }
  const within = new Set(scope)
  const relations = graph.relations.filter(edge => within.has(edge.from) && within.has(edge.to))
  const linked = new Map<string, number>()
  for (const edge of relations) {
    linked.set(edge.from, (linked.get(edge.from) ?? 0) + 1)
    linked.set(edge.to, (linked.get(edge.to) ?? 0) + 1)
  }
  return { scope, relations, weak: scope.filter(path => (linked.get(path) ?? 0) === 0) }
}

/**
 * Build the candidate record from a trigger and its verified cluster.
 * @param input - trigger facts, the chosen component, and the batch coordinates.
 * @returns the candidate fields, or a suppression reason when the evidence moved.
 */
export function buildCandidate(input: {
  readonly turn: number
  readonly step: number
  readonly facts: readonly CandidateFact[]
  readonly mutations: readonly MutationFact[]
  readonly changedFiles: readonly string[]
  readonly windowSteps: number
  readonly acceptance: CandidateBasis
  readonly invariants: readonly string[]
  readonly located: readonly string[]
  readonly cluster: CandidateCluster
}): CandidateDerivation {
  const { scope, relations, weak } = input.cluster
  const inScope = (path: string | undefined): boolean => path !== undefined && scope.includes(path)
  if (input.mutations.some(fact => inScope(fact.path)) || input.changedFiles.some(inScope)) {
    return { kind: 'suppressed', reason: 'scope_already_changed' }
  }
  const window = input.facts.filter(fact => fact.turn === input.turn
    && fact.step <= input.step
    && fact.step > input.step - input.windowSteps)
  // "Read" is judged over the whole turn: a file read long before the check is
  // still read, and labeling it unread would misstate the evidence.
  const readPaths = new Set(input.facts
    .filter(fact => fact.kind === 'read' && fact.turn === input.turn && fact.step <= input.step)
    .map(fact => fact.path))
  const searchedOnly = scope.filter(path => !readPaths.has(path))
  const unrelatedRead = input.located.filter(path => !scope.includes(path) && readPaths.has(path)).slice(0, 3)
  const outsideHits = input.located.filter(path => !scope.includes(path) && !readPaths.has(path)).slice(0, 3)
  const changedOutside = input.mutations
    .filter(fact => fact.path !== undefined && !scope.includes(fact.path))
    .map(fact => fact.path as string)
    .slice(0, 3)
  const unknownDependencies = [
    ...searchedOnly.map(path => path + '：仅有搜索命中，未读取其内容'),
    ...unrelatedRead.map(path => path + '：已读取，但未与范围内文件形成可确认关系'),
    ...outsideHits.map(path => path + '：仅有搜索命中，未读取其内容'),
    ...changedOutside.map(path => path + '：已被修改，不在候选范围内'),
  ].slice(0, 5)
  // One citation per observed item: re-reading the same file, or re-running the
  // same check, is the same evidence, not new evidence.
  const citations = new Map<string, CandidateFact>()
  for (const fact of window) {
    if (fact.path !== undefined && !scope.includes(fact.path) && fact.kind !== 'check') continue
    citations.set(fact.kind + ':' + (fact.path ?? fact.pattern ?? fact.command ?? ''), fact)
  }
  const basis = [...citations.values()].sort((left, right) => left.step - right.step).slice(-8)
  // A candidate is the pair (scope, acceptance). Re-reading the same files or
  // re-running the same check is more evidence for the same candidate, not a
  // new one, so it must not consume another proposal.
  const fingerprint = createHash('sha256').update(JSON.stringify({
    scope: [...scope].sort(),
    acceptance: input.acceptance.command,
  })).digest('hex').slice(0, 16)
  return {
    kind: 'proposed', scope: [...scope], basis, invariants: [...input.invariants],
    unknownDependencies, acceptance: input.acceptance, fingerprint,
    relations, weak: [...weak],
  }
}

/** Compact one-line rendering of the evidence a candidate cites. */
export function renderBasis(basis: readonly CandidateBasis[]): string {
  return basis.map((fact) => {
    if (fact.kind === 'check') {
      const counts = fact.passed === undefined && fact.failed === undefined
        ? fact.ok === false ? '（命令非零退出）' : ''
        : `（${fact.passed ?? 0} 通过 / ${fact.failed ?? 0} 失败）`
      return `step ${fact.step} 运行 \`${fact.command}\`${counts}`
    }
    if (fact.kind === 'search') return `step ${fact.step} grep "${fact.pattern ?? '?'}" 命中 ${fact.path}`
    return `step ${fact.step} 读取 ${fact.path}`
  }).join('；')
}

/**
 * Render the parent-facing proposal message. It states what the host observed,
 * what it could not confirm, and the two ways to answer; it never claims
 * approval or independence.
 * @param record - the proposed candidate.
 * @returns the developer message text.
 */
export function renderProposal(record: CandidateRecord): string {
  const lines = [
    `[HOST CANDIDATE ${record.id}] 由你在此前工具调用中的结果自动生成，未确认，也不是委派批准。`,
    `范围：${record.scope.join('、')}`,
    `依据：${renderBasis(record.basis)}`,
  ]
  if (record.observedRelations.length > 0) {
    lines.push(`已在源码中确认的关系：${record.observedRelations.map(edge => edge.kind === 'import'
      ? `${edge.from} 导入 ${edge.to}`
      : `${edge.from} 与 ${edge.to} 共享导入 ${edge.via ?? '?'}`).join('；')}`)
  }
  if (record.weakRelations.length > 0) {
    lines.push(`仅有共现、未确认关系：${record.weakRelations.join('、')}`)
  }
  if (record.unknownDependencies.length > 0) lines.push(`未知：${record.unknownDependencies.join('；')}`)
  lines.push(`验收入口（当前失败，委派后由宿主重跑；宿主未验证它是否覆盖上述范围）：\`${record.acceptance}\``)
  if (record.invariants.length > 0) lines.push(`不变量：${record.invariants.join('；')}`)
  lines.push(
    `如果这就是你下一步要做的工作：调用 request_delegation，candidate="${record.id}"，并用 goal 一句话说明行为目标；`
    + '你不同意的字段直接传入覆盖。如果它已过时或不对：调用 request_delegation，candidate="'
    + `${record.id}"，stale=true。不要为了委派而确认。`,
  )
  return lines.join('\n')
}

/**
 * Tracks candidate evidence and lifecycle per Session, and delivers at most one
 * proposal at the step boundary that follows the batch that made it ripe.
 */
export class CandidateTracker {
  private readonly bySession = new WeakMap<Session, SessionEvidence>()

  /**
   * @param ctx - plugin context whose Session events feed the tracker.
   * @param config - validated generation policy.
   * @param changedFilesOf - reuses the Session tracker's already-mutated paths.
   */
  constructor(
    ctx: Context,
    private readonly config: ResolvedCandidateConfig,
    private readonly changedFilesOf: (session: Session) => readonly string[] = () => [],
  ) {
    ctx.on('session/event', (session: Session, event: SessionEvent) => { this.observe(session, event) })
  }

  /** Whether this tracker was configured at all; the host uses it to shape the tool. */
  get enabled(): boolean {
    return this.config.enabled
  }

  /**
   * Read one Session's candidate state.
   * @param session - Session to read.
   * @returns the mutable state, created on first use.
   */
  private state(session: Session): SessionEvidence {
    let state = this.bySession.get(session)
    if (state === undefined) {
      state = emptyEvidence()
      this.bySession.set(session, state)
    }
    return state
  }

  /**
   * The candidate a parent confirmation may still use.
   * @param session - parent Session that received the proposal.
   * @param id - candidate id the parent passed back.
   * @returns the record, or undefined when this Session never proposed that id.
   */
  resolve(session: Session, id: string): CandidateRecord | undefined {
    return this.state(session).candidates.find(candidate => candidate.id === id)
  }

  /**
   * Mark a candidate confirmed by the parent, before the native Decision runs.
   * @param session - parent Session.
   * @param id - confirmed candidate id.
   * @param goal - the parent's one-sentence behavior goal.
   * @returns the confirmed record, or undefined when it is no longer usable.
   */
  confirm(session: Session, id: string, goal: string): CandidateRecord | undefined {
    const record = this.usable(session, id)
    if (record === undefined) return undefined
    record.status = 'confirmed'
    record.parentGoal = goal
    this.audit({ kind: 'candidate/confirmed', candidateId: id, turn: record.turn, step: record.proposalStep })
    return record
  }

  /**
   * Record that the parent reported the candidate as stale or wrong.
   * @param session - parent Session.
   * @param id - candidate id.
   * @param reason - the parent's one-line correction, when it gave one.
   * @returns whether a proposed candidate was rejected.
   */
  reject(session: Session, id: string, reason: string | undefined): boolean {
    const record = this.usable(session, id)
    if (record === undefined) return false
    record.status = 'rejected'
    record.reason = reason?.slice(0, 240) ?? 'parent_rejected'
    this.audit({ kind: 'candidate/rejected', candidateId: id, reason: record.reason })
    return true
  }

  /**
   * Record what the native Decision did with a confirmed candidate.
   * @param session - parent Session.
   * @param id - confirmed candidate id.
   * @param status - delegated, kept, or expired when the segment failed verification.
   * @param reason - machine-readable reason, when there is one.
   */
  settle(session: Session, id: string, status: CandidateStatus, reason?: string): void {
    const record = this.state(session).candidates.find(candidate => candidate.id === id)
    if (record === undefined) return
    record.status = status
    if (reason !== undefined) record.reason = reason
    this.audit({ kind: `candidate/${status}`, candidateId: id, ...reason === undefined ? {} : { reason } })
  }

  /**
   * Whether the candidate's target was already edited at or after its proposal,
   * which makes the confirmation a late submission rather than a pre-implementation one.
   * @param session - parent Session.
   * @param record - candidate being confirmed.
   * @param changedFiles - paths the Session tracker already saw mutated.
   * @returns whether implementation of the target had started before confirmation.
   */
  isLate(session: Session, record: CandidateRecord, changedFiles: readonly string[]): boolean {
    const state = this.state(session)
    return changedFiles.some(path => record.scope.includes(path))
      || state.mutations.some(fact => fact.step >= record.proposalStep
        && fact.path !== undefined && record.scope.includes(fact.path))
  }

  /** Fold one durable Session event into the evidence and lifecycle. */
  private observe(session: Session, event: SessionEvent): void {
    const state = this.state(session)
    switch (event.type) {
      case 'turn/start':
        state.turn = event.data.turn
        state.step = 0
        state.facts = []
        state.mutations = []
        state.calls = new Map()
        state.jobs = new Map()
        state.pending = undefined
        return
      case 'step/start':
        state.step = event.data.step
        this.deliver(session, state, event.data.turn, event.data.step)
        return
      case 'tool/call':
        state.calls.set(event.data.callId, this.callFact(event.data.name, event.data.arguments))
        return
      case 'tool/result':
        this.observeResult(session, state, event)
        return
      case 'step/end':
        this.settleBatch(session, state, event.data.turn, event.data.step)
        return
      case 'turn/end':
        this.expireTurn(state)
        return
      default:
        return
    }
  }

  /** Whitelisted facts of one tool call, held until its result arrives. */
  private callFact(tool: string, argumentsText: string): PendingCall {
    const args = argumentObject(argumentsText)
    const path = filePathOf(tool, args)
    const paths = tool === 'apply_patch' ? patchPaths(args?.['input']) : undefined
    const pattern = typeof args?.['pattern'] === 'string' ? args['pattern'].slice(0, 120) : undefined
    const command = typeof args?.['command'] === 'string' && ['bash', 'pwsh', 'shell', 'sh'].includes(tool)
      ? args['command'].slice(0, 240)
      : undefined
    const jobId = tool === 'job_output' && typeof args?.['job_id'] === 'string' ? args['job_id'] : undefined
    const mutates = MUTATING_TOOLS.has(tool) && !(tool === 'str_replace_editor' && args?.['command'] === 'view')
    return {
      tool,
      ...path === undefined ? {} : { path },
      ...paths === undefined ? {} : { paths },
      ...pattern === undefined ? {} : { pattern },
      ...command === undefined ? {} : { command },
      ...jobId === undefined ? {} : { jobId },
      mutates,
    }
  }

  /** Fold one tool result into a fact, a mutation, or nothing. */
  private observeResult(
    session: Session,
    state: SessionEvidence,
    event: Extract<SessionEvent, { type: 'tool/result' }>,
  ): void {
    if (event.surfaceOp !== 'append') return
    const pending = state.calls.get(event.data.message.toolCallId)
    state.calls.delete(event.data.message.toolCallId)
    if (pending === undefined) return
    const turn = state.turn
    const step = event.data.step
    const toolCallId = event.data.message.toolCallId
    const text = extractTextContent(event.data.message.content)
    const ok = event.data.message.isError !== true
    if (pending.mutates) {
      if (!ok) return
      const changed = pending.paths ?? (pending.path === undefined ? [] : [pending.path])
      for (const path of changed) {
        state.mutations.push({ turn, step, path: workspaceRelative(session, path) })
      }
      return
    }
    // A shell check launched in the background reports only its job id here;
    // its real outcome arrives through the job-output tool, which may run a
    // step or more later.
    const launched = /started background job (\S+)/u.exec(text)
    if (launched?.[1] !== undefined) {
      if (pending.command !== undefined && CHECK_COMMAND.test(pending.command)) {
        state.jobs.set(launched[1], { command: pending.command, turn, step, toolCallId })
      }
      return
    }
    if (pending.tool === 'job_output' && pending.jobId !== undefined) {
      const job = state.jobs.get(pending.jobId)
      if (job === undefined) return
      if (!/\[status: (?:completed|failed|killed)[^\]]*\]/u.test(text)) return
      const passed = countOf(PASSED_COUNT.exec(text))
      const failed = countOf(FAILED_COUNT.exec(text))
      const exit = /exit(?: code)?[:=] ?(-?\d+)/iu.exec(text)
      const jobOk = exit === null ? undefined : Number(exit[1]) === 0
      state.facts.push({
        kind: 'check', turn, step, toolCallId: job.toolCallId, command: job.command,
        ...jobOk === undefined ? {} : { ok: jobOk },
        ...passed === undefined ? {} : { passed },
        ...failed === undefined ? {} : { failed },
      })
      state.jobs.delete(pending.jobId)
      return
    }
    // A check that fails is exactly the observation a candidate needs, so the
    // result's own exit status must not discard it.
    if (pending.command !== undefined && CHECK_COMMAND.test(pending.command)) {
      const passed = countOf(PASSED_COUNT.exec(text))
      const failed = countOf(FAILED_COUNT.exec(text))
      state.facts.push({
        kind: 'check', turn, step, toolCallId, command: pending.command, ok,
        ...passed === undefined ? {} : { passed },
        ...failed === undefined ? {} : { failed },
      })
    } else if (ok && pending.tool === 'read' && pending.path !== undefined) {
      state.facts.push({ kind: 'read', turn, step, toolCallId, path: workspaceRelative(session, pending.path) })
    } else if (ok && pending.tool === 'grep' && pending.pattern !== undefined) {
      for (const hit of searchHitPaths(text)) {
        state.facts.push({
          kind: 'search', turn, step, toolCallId,
          path: workspaceRelative(session, hit), pattern: pending.pattern,
        })
      }
    }
    state.facts = state.facts.slice(-160)
    state.mutations = state.mutations.slice(-80)
  }

  /** Expire stale candidates and derive one new proposal for a completed batch. */
  private settleBatch(session: Session, state: SessionEvidence, turn: number, step: number): void {
    this.expireByEvidence(state, step)
    if (!this.config.enabled) return
    if (session.header.origin === 'subagent') return
    if (state.proposals >= this.config.maxProposals) return
    const input = {
      turn,
      step,
      facts: state.facts,
      mutations: state.mutations,
      changedFiles: this.changedFiles(session),
      windowSteps: this.config.windowSteps,
      minFiles: this.config.minFiles,
      requireFailingCheck: this.config.requireFailingCheck,
    }
    const trigger = deriveTrigger(input)
    if (trigger.kind === 'suppressed') {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: trigger.reason })
      return
    }
    const cluster = clusterFor({
      cwd: session.header.cwd,
      facts: state.facts,
      located: trigger.located,
      minFiles: this.config.minFiles,
      changed: path => input.changedFiles.includes(path)
        || state.mutations.some(fact => fact.path === path),
    })
    if ('reason' in cluster) {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: cluster.reason })
      return
    }
    const derivation = buildCandidate({
      ...input,
      acceptance: trigger.acceptance,
      invariants: trigger.invariants,
      located: trigger.located,
      cluster,
    })
    if (derivation.kind === 'suppressed') {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: derivation.reason })
      return
    }
    if (derivation.fingerprint === state.lastFingerprint) {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: 'duplicate_evidence' })
      return
    }
    const record: MutableCandidate = {
      id: `seg-${state.candidates.length + 1}`,
      turn,
      proposalStep: step,
      scope: derivation.scope,
      basis: derivation.basis,
      observedRelations: derivation.relations,
      weakRelations: derivation.weak,
      unknownDependencies: derivation.unknownDependencies,
      invariants: derivation.invariants,
      acceptance: derivation.acceptance.command ?? '',
      acceptanceBasis: derivation.acceptance,
      fingerprint: derivation.fingerprint,
      status: 'proposed',
    }
    state.candidates.push(record)
    state.proposals += 1
    state.lastFingerprint = derivation.fingerprint
    this.supersedePrevious(state, record)
    state.pending = { turn, step: step + 1, record: { ...record } }
    this.audit({
      kind: 'candidate/proposed', candidateId: record.id, turn, step,
      scope: record.scope, acceptance: record.acceptance,
      basis: record.basis.map(fact => ({ kind: fact.kind, step: fact.step, toolCallId: fact.toolCallId })),
      observedRelations: record.observedRelations, weakRelations: record.weakRelations,
      unknownDependencies: record.unknownDependencies, invariants: record.invariants,
    })
  }

  /** A newer candidate for the same task replaces one still awaiting confirmation. */
  private supersedePrevious(state: SessionEvidence, record: MutableCandidate): void {
    for (const candidate of state.candidates) {
      if (candidate === record || candidate.status !== 'proposed') continue
      candidate.status = 'expired'
      candidate.reason = `superseded_by_${record.id}`
      this.audit({ kind: 'candidate/expired', candidateId: candidate.id, reason: candidate.reason })
    }
  }

  /** Expire a proposed candidate whose scope changed or whose check now passes. */
  private expireByEvidence(state: SessionEvidence, step: number): void {
    for (const candidate of state.candidates) {
      if (candidate.status !== 'proposed') continue
      const mutated = state.mutations.some(fact => fact.step >= candidate.proposalStep
        && fact.path !== undefined && candidate.scope.includes(fact.path))
      const completed = candidate.scope.every(path => state.mutations.some(fact => fact.path === path))
      const passed = state.facts.some(fact => isPassingCheck(fact)
        && fact.command === candidate.acceptance && fact.step > candidate.proposalStep)
      const reason = completed ? 'target_implemented'
        : mutated ? 'scope_changed'
          : passed ? 'acceptance_now_passes'
            : undefined
      if (reason === undefined) continue
      candidate.status = 'expired'
      candidate.reason = reason
      this.audit({ kind: 'candidate/expired', candidateId: candidate.id, step, reason })
    }
  }

  /** A turn boundary ends every candidate that was never confirmed. */
  private expireTurn(state: SessionEvidence): void {
    state.pending = undefined
    for (const candidate of state.candidates) {
      if (candidate.status !== 'proposed') continue
      candidate.status = 'expired'
      candidate.reason = 'turn_ended'
      this.audit({ kind: 'candidate/expired', candidateId: candidate.id, reason: candidate.reason })
    }
  }

  /** Write one proposal into the step's request, before it prepares. */
  private deliver(session: Session, state: SessionEvidence, turn: number, step: number): void {
    const pending = state.pending
    if (pending === undefined || pending.turn !== turn || pending.step !== step) return
    state.pending = undefined
    const text = renderProposal(pending.record)
    // The append runs inside `step/start`, so a microtask defers it until the
    // Session surface can take it as its own event before this step's request.
    queueMicrotask(() => {
      if (state.step !== step) return
      try {
        session.append('developer/message', {
          turn,
          step,
          message: createDeveloperMessage({
            source: { kind: 'decision-candidate' },
            content: [{ type: 'text', text }],
          }),
        }, { surfaceOp: 'append' })
        this.audit({ kind: 'candidate/delivered', candidateId: pending.record.id, turn, step, bytes: text.length })
      } catch (error: unknown) {
        this.audit({ kind: 'candidate/delivery_failed', candidateId: pending.record.id, reason: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  /** Only a still-proposed candidate may be confirmed or rejected. */
  private usable(session: Session, id: string): MutableCandidate | undefined {
    const record = this.state(session).candidates.find(candidate => candidate.id === id)
    return record?.status === 'proposed' ? record : undefined
  }

  /** Paths the Session tracker already saw mutated. */
  private changedFiles(session: Session): readonly string[] {
    return this.changedFilesOf(session)
  }

  /** Append one bounded lifecycle record. */
  private audit(record: Record<string, unknown>): void {
    if (this.config.auditPath === undefined) return
    try {
      appendFileSync(this.config.auditPath, `${JSON.stringify({ time: Date.now(), ...record })}\n`)
    } catch {
      // Audit never changes execution.
    }
  }
}
