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
  readonly kind: 'import'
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
  | { readonly kind: 'proposed'; readonly scope: string[]; readonly basis: CandidateBasis[]; readonly invariants: string[]; readonly unknownDependencies: string[]; readonly acceptance: CandidateBasis; readonly fingerprint: string }
  | { readonly kind: 'suppressed'; readonly reason: string }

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

/**
 * Derive at most one candidate from the facts visible up to and including
 * `step`. Pure: no IO, no clock, no future event.
 * @param input - the completed batch's bounded facts and generation parameters.
 * @returns one candidate, or the reason the host proposed none.
 */
export function deriveCandidate(input: DerivationInput): CandidateDerivation {
  const window = input.facts.filter(fact => fact.turn === input.turn
    && fact.step <= input.step
    && fact.step > input.step - input.windowSteps)
  const located = [...new Set(window.flatMap(fact => fact.path === undefined ? [] : [fact.path]))]
  if (located.length < input.minFiles) return { kind: 'suppressed', reason: 'evidence_too_thin' }
  const counts = new Map<string, number>()
  for (const path of located) counts.set(dirname(path), (counts.get(dirname(path)) ?? 0) + 1)
  const cluster = [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]
  if (cluster === undefined || cluster[1] < 2) return { kind: 'suppressed', reason: 'no_local_cluster' }
  const scope = located.filter(path => dirname(path) === cluster[0]).slice(-6)
  if (scope.length < 2) return { kind: 'suppressed', reason: 'no_local_cluster' }
  const inScope = (path: string | undefined): boolean => path !== undefined && scope.includes(path)
  if (input.mutations.some(fact => inScope(fact.path)) || input.changedFiles.some(inScope)) {
    return { kind: 'suppressed', reason: 'scope_already_changed' }
  }
  const checks = window.filter((fact): fact is CandidateFact & { command: string } =>
    fact.kind === 'check' && fact.command !== undefined && RUNNABLE_COMMAND.test(fact.command))
  // An observed check counts as failing either because it reported failed
  // tests or because its command exited non-zero; the host only needs an entry
  // it can re-run after the segment, never a claim about what it proves.
  const failing = checks.filter(fact => (fact.failed ?? 0) > 0 || fact.ok === false)
  const acceptance = failing.at(-1) ?? (input.requireFailingCheck ? undefined : checks.at(-1))
  if (acceptance === undefined) {
    return { kind: 'suppressed', reason: input.requireFailingCheck ? 'no_failing_check' : 'no_observed_check' }
  }
  const invariants = [...new Map(checks
    .filter(fact => fact.command !== acceptance.command && isPassingCheck(fact))
    .map(fact => [fact.command, fact])).values()]
    .slice(-2)
    .map(fact => `\`${fact.command}\` 在 step ${fact.step} 通过${fact.passed === undefined ? '' : `（${fact.passed} 项通过）`}`)
  const searchedOnly = scope.filter(path => !window.some(fact => fact.kind === 'read' && fact.path === path))
  const outsideHits = located.filter(path => !scope.includes(path)
    && !window.some(fact => fact.kind === 'read' && fact.path === path)).slice(0, 3)
  const changedOutside = input.mutations
    .filter(fact => fact.path !== undefined && !scope.includes(fact.path))
    .map(fact => fact.path as string)
    .slice(0, 3)
  const unknownDependencies = [
    ...searchedOnly.map(path => `${path}：仅有搜索命中，未读取其内容`),
    ...outsideHits.map(path => `${path}：同窗口搜索命中但未读取，可能是被遗漏的依赖`),
    ...changedOutside.map(path => `${path}：同窗口已被修改，不在候选范围内`),
  ].slice(0, 5)
  // One citation per observed item: re-reading the same file, or re-running the
  // same check, is the same evidence, not new evidence. A genuinely new item
  // still changes the set and therefore the fingerprint.
  const citations = new Map<string, CandidateFact>()
  for (const fact of window) {
    if (fact.path !== undefined && !scope.includes(fact.path) && fact.kind !== 'check') continue
    citations.set(`${fact.kind}:${fact.path ?? fact.pattern ?? fact.command}`, fact)
  }
  const basis = [...citations.values()].sort((left, right) => left.step - right.step).slice(-8)
  const fingerprint = createHash('sha256').update(JSON.stringify({
    scope,
    acceptance: acceptance.command,
    evidence: basis.map(fact => `${fact.kind}:${fact.path ?? fact.pattern ?? fact.command}`).sort(),
  })).digest('hex').slice(0, 16)
  return { kind: 'proposed', scope, basis, invariants, unknownDependencies, acceptance, fingerprint }
}

/** A resolved import specifier inside the scope set, if any. */
function importTarget(fromPath: string, specifier: string, scope: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const base = dirname(fromPath)
  const candidates = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js']
    .map(suffix => posix.normalize(posix.join(base, `${specifier}${suffix}`)))
  return candidates.find(value => scope.has(value))
}

/**
 * Verify import relations among the candidate's own files. This is the only
 * static check the host performs: it reads at most six small source files and
 * matches relative import specifiers, so an edge is an observation from the
 * files, not an inference from co-occurrence.
 * @param cwd - repository root the paths are relative to.
 * @param scope - candidate scope paths.
 * @returns verified edges and the scope paths left with no verified edge.
 */
export function importRelations(
  cwd: string | undefined,
  scope: readonly string[],
): { readonly relations: CandidateRelation[]; readonly weak: string[] } {
  const set = new Set(scope)
  const relations: CandidateRelation[] = []
  if (cwd === undefined) return { relations, weak: [...scope] }
  for (const path of scope) {
    if (!SOURCE_SUFFIXES.some(suffix => path.endsWith(suffix))) continue
    const absolute = resolve(cwd, path)
    if (!absolute.startsWith(resolve(cwd)) || !existsSync(absolute)) continue
    let text: string
    try {
      if (statSync(absolute).size > MAX_RELATION_BYTES) continue
      text = readFileSync(absolute, 'utf8')
    } catch {
      continue
    }
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/gu)) {
      const specifier = match[1]
      if (specifier === undefined) continue
      const target = importTarget(path, specifier, set)
      if (target !== undefined && target !== path && !relations.some(edge => edge.from === path && edge.to === target)) {
        relations.push({ from: path, to: target, kind: 'import' })
      }
    }
  }
  const connected = new Set(relations.flatMap(edge => [edge.from, edge.to]))
  return { relations, weak: scope.filter(path => !connected.has(path)) }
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
    lines.push(`已在源码中确认的关系：${record.observedRelations.map(edge => `${edge.from} 导入 ${edge.to}`).join('；')}`)
  }
  if (record.weakRelations.length > 0) {
    lines.push(`仅有共现、未确认关系：${record.weakRelations.join('、')}`)
  }
  if (record.unknownDependencies.length > 0) lines.push(`未知：${record.unknownDependencies.join('；')}`)
  lines.push(`验收入口（当前失败，委派后由宿主重跑）：\`${record.acceptance}\``)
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
    const derivation = deriveCandidate({
      turn,
      step,
      facts: state.facts,
      mutations: state.mutations,
      changedFiles: this.changedFiles(session),
      windowSteps: this.config.windowSteps,
      minFiles: this.config.minFiles,
      requireFailingCheck: this.config.requireFailingCheck,
    })
    if (derivation.kind === 'suppressed') {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: derivation.reason })
      return
    }
    if (derivation.fingerprint === state.lastFingerprint) {
      this.audit({ kind: 'candidate/suppressed', turn, step, reason: 'duplicate_evidence' })
      return
    }
    const relations = importRelations(session.header.cwd, derivation.scope)
    const record: MutableCandidate = {
      id: `seg-${state.candidates.length + 1}`,
      turn,
      proposalStep: step,
      scope: derivation.scope,
      basis: derivation.basis,
      observedRelations: relations.relations,
      weakRelations: relations.weak,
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
