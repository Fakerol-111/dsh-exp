/** Directory, source, relation, and delivery behavior without an external model. */

import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { exploreRepository, mapConcurrent } from '../src/engine.ts'
import { loadPrompts } from '../src/prompts.ts'
import type { Decide, RepositoryEntry, ExplorationIO, ExplorationLimits, Question, Trace } from '../src/types.ts'

const prompts = await loadPrompts(fileURLToPath(new URL('../src/prompts/', import.meta.url)))
const limits: ExplorationLimits = { handoffMode: 'source', model: 'aiXdecision-test', concurrency: 3, batchObjects: 3, maxRequestBytes: 65536,
  maxFileBytes: 100000, maxSourceBytes: 1000000, maxChunkBytes: 1000, maxHandoffBytes: 30000, maxHandoffIndexBytes: 4000,
  maxInventoryEntries: 10000, previewLines: 2, treeDepth: 2, maxRounds: 8,
  excludedDirectoryNames: ['.git'], protectedFilePatterns: ['(^|/)\\.env($|\\.)'] }

function memoryIO(sources: Record<string, string>, read?: ExplorationIO['read']): ExplorationIO {
  return {
    async list(path) {
      const found = new Map<string, RepositoryEntry>()
      for (const [key, source] of Object.entries(sources)) {
        const prefix = path === '.' ? '' : path + '/'
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const name = rest.split('/')[0]!
        found.set(name, { name, kind: rest.includes('/') ? 'directory' : 'file', bytes: Buffer.byteLength(source) })
      }
      return [...found.values()].reverse()
    },
    read: read ?? (async path => sources[path]!),
    async diff() { return { text: '', status: 'observed', complete: true, error: null } },
  }
}

function decisions(choose: (state: Record<string, unknown>, question: Question) => boolean): Decide {
  return async (state, questions) => ({ ok: true, inputTokens: 100, model: limits.model, error: null,
    answers: Object.fromEntries(questions.map(question => [question.name,
      { choice: choose(state, question) ? question.choices[0]!.value : question.choices.find(choice => choice.value === 'no' || choice.value === 'defer')!.value,
        probability: 0.51 }])) })
}

function candidatePath(state: Record<string, unknown>, question: Question): string | undefined {
  const key = state.stage === 'directories' ? 'directories' : state.stage === 'relations' ? 'relations'
    : state.stage === 'handoff' ? 'evidence' : 'files'
  const candidates = state[key] as { path: string }[]
  return candidates[Number(question.name.slice('select_'.length))]?.path
}

function run(sources: Record<string, string>, decide = decisions(() => true), overrides: Partial<ExplorationLimits> = {},
  trace: Trace = () => {}, io = memoryIO(sources)) {
  return exploreRepository('Fix the example behavior.', io, decide, prompts, { ...limits, ...overrides }, new AbortController().signal, trace)
}

describe('source exploration', () => {
  it('executes every yes choice below the former probability threshold and hands off original lines', async () => {
    const source = 'def example():\n    return 1'
    const records: { kind: string; data: Record<string, unknown> }[] = []
    const result = await run({ 'src/example.py': source }, undefined, {}, (kind, data) => records.push({ kind, data }))
    expect(result).toMatchObject({ status: 'complete', stopReason: 'frontier_exhausted',
      stats: { loadedFiles: 1, uniqueSourceLinesSent: 2, uniqueFullSourceLinesSent: 2, selectedFiles: 1, selectedLines: 2 } })
    expect(result.selected[0]?.source).toBe(source)
    expect(result.context).toContain('1: def example():\n2:     return 1')
    expect(result.context).not.toMatch(/sha256|source:|file:|insufficient_probability/)
    expect(records.filter(record => record.kind === 'selection').every(record => record.data.operationAllowed)).toBe(true)
    expect(result.stats.repeatedSourceLinesSent).toBeGreaterThan(0)
  })

  it('pages more than 32 candidates without dropping later files', async () => {
    const files = Object.fromEntries(Array.from({ length: 41 }, (_, index) => [`file${String(index).padStart(2, '0')}.py`, `value = ${index}\n`]))
    let assessed = 0
    const decide = decisions((state, question) => {
      if (state.stage !== 'files') return true
      assessed++
      return candidatePath(state, question) === 'file40.py'
    })
    const result = await run(files, decide)
    expect(assessed).toBe(41)
    expect(result.selected.map(block => block.path)).toEqual(['file40.py'])
    expect(result.deferred).toHaveLength(40)
    expect(result.stats.jevRequests).toBeGreaterThan(13)
  })

  it('reopens a deferred directory through a selected source import', async () => {
    const decide = decisions((state, question) => state.stage !== 'directories' || !question.instructions.includes('hidden'))
    const result = await run({ 'src/api.py': 'from hidden.util import calculate\ndef api():\n    return calculate()\n',
      'hidden/util.py': 'def calculate():\n    return 1\n' }, decide)
    expect(result.selected.map(block => block.path)).toEqual(['src/api.py', 'hidden/util.py'])
    expect(result.deferred).toContain('hidden')
    expect(result.deferred).not.toContain('hidden/util.py')
  })

  it('retains unresolved questions separately from explicit no choices', async () => {
    const decide: Decide = async () => ({ ok: true, answers: {}, inputTokens: null, model: limits.model, error: null })
    const result = await run({ 'one.py': 'value = 1\n' }, decide)
    expect(result.status).toBe('partial')
    expect(result.unresolved).toEqual(['answer:files:file:one.py:select'])
    expect(result.deferred).toEqual([])
    expect(result.stats.jevInputTokens).toBeNull()
  })

  it('preserves selected evidence after a later service failure', async () => {
    const good = decisions((state, question) => state.stage !== 'directories' || !question.instructions.includes('hidden'))
    const decide: Decide = async (state, questions, signal, stage) => {
      if (stage === 'relations') throw new Error('fixture service failure')
      return good(state, questions, signal, stage)
    }
    const result = await run({ 'src/api.py': 'from hidden.util import calculate\n', 'hidden/util.py': 'value = 1\n' }, decide)
    expect(result.status).toBe('partial')
    expect(result.stopReason).toBe('host_error')
    expect(result.context).toContain('from hidden.util import calculate')
  })

  it('keeps the complete handoff within UTF-8 byte limits and always reports omissions', async () => {
    const sources = { 'one.py': 'value = "中文中文中文"\n'.repeat(30) }
    const full = await run(sources, undefined, { maxChunkBytes: 150 })
    const budget = Math.floor(Buffer.byteLength(full.context) / 2)
    const limited = await run(sources, undefined, { maxChunkBytes: 150, maxHandoffBytes: budget })
    expect(Buffer.byteLength(limited.context)).toBeLessThanOrEqual(budget)
    expect(limited.omittedFromHandoff.length).toBeGreaterThan(0)
    expect(limited.context).toContain(`The handoff budget omitted ${limited.omittedFromHandoff.length} source blocks.`)
    expect(limited.context.endsWith('</repository-evidence>')).toBe(true)
    expect(limited.locations.length).toBeGreaterThan(limited.selected.length)
    expect(limited.context).toContain('### Selected locations')
    const tiny = await run(sources, undefined, { maxHandoffBytes: 1 })
    expect(tiny.context).toBe('')
    expect(tiny.status).toBe('partial')
    const exact = await run(sources, undefined, { maxChunkBytes: 150, maxHandoffBytes: Buffer.byteLength(full.context) })
    expect(exact.context).toBe(full.context)
    expect(exact.omittedFromHandoff).toEqual([])
  })

  it('hands off locations without source while preserving the same native decisions', async () => {
    const sources = { 'one.py': 'def example():\n    return 123456789\n'.repeat(20) }
    const sourceStates: unknown[] = []
    const locationStates: unknown[] = []
    const good = decisions(() => true)
    const observe = (states: unknown[]): Decide => (state, questions, signal, stage) => {
      states.push({ state, questions })
      return good(state, questions, signal, stage)
    }
    const source = await run(sources, observe(sourceStates), { maxChunkBytes: 150 })
    const locations = await run(sources, observe(locationStates), { maxChunkBytes: 150, handoffMode: 'locations' })
    expect(locationStates).toEqual(sourceStates)
    expect(locations.locations).toEqual(source.locations)
    expect(locations.context).toContain('- one.py:1-')
    expect(locations.context).not.toMatch(/123456789|def example|\(modify\)|example,|source blocks/)
    expect(locations.handoffMode).toBe('locations')
    expect(locations.status).toBe('complete')
    expect(locations.selected).toEqual([])
    expect(locations.omittedFromHandoff).toEqual([])
    expect(locations.stats.selectedLines).toBe(0)
    expect(locations.stats.indexedRanges).toBe(locations.locations.length)
    const exact = await run(sources, undefined, { maxChunkBytes: 150, handoffMode: 'locations', maxHandoffBytes: Buffer.byteLength(locations.context) })
    expect(exact.context).toBe(locations.context)
    const limited = await run(sources, undefined, { maxChunkBytes: 150, handoffMode: 'locations', maxHandoffIndexBytes: 80 })
    expect(limited.status).toBe('partial')
    expect(limited.omittedFromIndex.length).toBeGreaterThan(0)
    expect(limited.context).toContain('selected locations do not fit the location index')
    expect(Buffer.byteLength(limited.context)).toBeLessThanOrEqual(limits.maxHandoffBytes)
    const tiny = await run(sources, undefined, { handoffMode: 'locations', maxHandoffBytes: 1 })
    expect(tiny.context).toBe('')
    expect(tiny.omittedFromHandoff).toEqual([])
    expect(tiny.omittedFromIndex.length).toBeGreaterThan(0)
  })

  it('reports an oversized shared state without sending an invalid request', async () => {
    let called = false
    const result = await run({ 'one.py': 'value = 1\n' }, async () => { called = true; throw new Error('unexpected request') }, { maxRequestBytes: 1 })
    expect(called).toBe(false)
    expect(result.unresolved).toContain('request_bytes:file:one.py')
    expect(result.status).toBe('partial')
  })

  it('does not load configured credential files or excluded directories', async () => {
    const result = await run({ '.env': 'SECRET=fixture', '.git/config': 'private', 'src/one.py': 'value = 1\n' })
    expect(result.stats.inventoryFiles).toBe(1)
    expect(result.stats.loadedFiles).toBe(1)
  })

  it('continues source exploration when git metadata is unavailable', async () => {
    const sources = { 'src/api.py': 'value = 1\n' }
    const io = memoryIO(sources)
    io.diff = async () => { throw new Error('fixture git backend unavailable') }
    const result = await run(sources, undefined, {}, undefined, io)
    expect(result.status).toBe('partial')
    expect(result.stopReason).toBe('frontier_exhausted')
    expect(result.unresolved).toContain('git_diff_incomplete')
    expect(result.selected.map(block => block.path)).toEqual(['src/api.py'])
    expect(result.stats.jevRequests).toBeGreaterThan(0)
  })

  it('passes only the import source block to relation questions', async () => {
    let relationBytes = 0
    const good = decisions((state, question) => state.stage !== 'directories' || !question.instructions.includes('hidden'))
    const decide: Decide = async (state, questions, signal, stage) => {
      if (stage === 'relations') {
        relationBytes = Buffer.byteLength(JSON.stringify(state))
        expect(state).not.toHaveProperty('read_evidence')
      }
      return good(state, questions, signal, stage)
    }
    const source = 'from hidden.util import calculate\n' + 'value = 1\n'.repeat(300)
    await run({ 'src/api.py': source, 'hidden/util.py': 'value = 1\n' }, decide, { maxChunkBytes: 100 })
    expect(relationBytes).toBeGreaterThan(0)
    expect(relationBytes).toBeLessThan(2500)
  })

  it('reconsiders a deferred file using newly read import evidence', async () => {
    const visits: unknown[] = []
    const decide = decisions((state, question) => {
      if (state.stage !== 'files' || candidatePath(state, question) !== 'helper.py') return true
      visits.push(state)
      return state.round === 1
    })
    const result = await run({ 'helper.py': 'def calculate():\n    return 1\n',
      'src/api.py': 'from helper import calculate\n' }, decide)
    expect(visits).toHaveLength(2)
    expect(JSON.stringify(visits[1])).toContain('incoming_relation')
    expect(JSON.stringify(visits[1])).toContain('from helper import calculate')
    expect(result.selected.map(block => block.path)).toEqual(['src/api.py', 'helper.py'])
    expect(result.deferred).not.toContain('helper.py')
    expect(result.stats.loadedFiles).toBe(2)
  })

  it('visits each import edge once and terminates a source cycle', async () => {
    const result = await run({ 'a.py': 'from b import value\n', 'b.py': 'from a import value\n' })
    expect(result.status).toBe('complete')
    expect(result.stats.jevRequests).toBe(5)
    expect(result.selected.map(block => block.path)).toEqual(['a.py', 'b.py'])
  })

  it('reports every configured budget without discarding already observed source', async () => {
    const sources = { 'one.py': 'value = 1\n', 'src/two.py': 'value = 2\n' }
    const inventory = await run(sources, undefined, { maxInventoryEntries: 1 })
    expect(inventory.stopReason).toBe('inventory_budget')
    expect(inventory.stats.inventoryFiles).toBe(1)
    const file = await run(sources, undefined, { maxFileBytes: 1 })
    expect(file.unresolved).toContain('file_bytes:one.py')
    const total = await run(sources, undefined, { maxSourceBytes: 1 })
    expect(total.unresolved).toContain('source_budget:one.py')
    const line = await run(sources, undefined, { maxChunkBytes: 1 })
    expect(line.unresolved).toContain('read:one.py')
    expect(line.stats.loadedFiles).toBe(0)
  })

  it('retains failed directory and file operations as partial coverage', async () => {
    const sources = { 'src/one.py': 'value = 1\n', 'root.py': 'value = 2\n' }
    const io = memoryIO(sources, async () => { throw new Error('fixture read denied') })
    const list = io.list.bind(io)
    io.list = async (path, signal) => {
      if (path === 'src') throw new Error('fixture listing denied')
      return list(path, signal)
    }
    const result = await run(sources, undefined, {}, undefined, io)
    expect(result.status).toBe('partial')
    expect(result.unresolved).toContain('list:src')
    expect(result.unresolved).toContain('read:root.py')
  })

  it('distinguishes directory and relation round exhaustion', async () => {
    const nested = await run({ 'src/nested/one.py': 'value = 1\n' }, undefined, { maxRounds: 1 })
    expect(nested.stopReason).toBe('directory_round_budget')
    expect(nested.unresolved).toContain('directory:src/nested')
    const decide = decisions((state, question) => state.stage !== 'directories' || !question.instructions.includes('hidden'))
    const relation = await run({ 'src/api.py': 'from hidden.util import calculate\n', 'hidden/util.py': 'value = 1\n' }, decide,
      { maxRounds: 1 })
    expect(relation.stopReason).toBe('file_round_budget')
    expect(relation.unresolved).toContain('frontier:hidden/util.py')
  })

  it('follows relative Python and JavaScript imports without interpreting them as a runtime graph', async () => {
    const sources = { 'src/api.py': 'from .util import calculate\n', 'src/util.py': 'def calculate():\n    return 1\n',
      'src/client.js': 'import { calculate } from "./util.js"\n', 'src/util.js': 'export function calculate() { return 1 }\n' }
    const edges: unknown[] = []
    const good = decisions(() => true)
    const decide: Decide = async (state, questions, signal, stage) => {
      if (stage === 'relations') edges.push(...state.relations as unknown[])
      return good(state, questions, signal, stage)
    }
    const result = await run(sources, decide)
    expect(result.status).toBe('complete')
    expect(JSON.stringify(edges)).toContain('src/util.py')
    expect(JSON.stringify(edges)).toContain('src/util.js')
    expect(JSON.stringify(edges)).toContain('inventory_path_match')
  })

  it('preserves empty files, profiles, unknown file sizes, and non-regular exclusions as separate facts', async () => {
    const sources = { 'README.md': '# Profile\nContext\nMore\n', 'empty.py': '' }
    const io = memoryIO(sources)
    const list = io.list.bind(io)
    io.list = async (path, signal) => [...await list(path, signal).then(entries => entries.map(entry => ({ ...entry, bytes: null }))),
      ...path === '.' ? [{ name: 'link', kind: 'other' as const, bytes: null }] : []]
    const result = await run(sources, undefined, {}, undefined, io)
    expect(result.stats.loadedFiles).toBe(2)
    expect(result.selected.map(block => block.path)).toContain('README.md')
    expect(result.locations.map(block => block.path)).not.toContain('empty.py')
  })

  it('returns explicit cancellation and timeout results from an aborted host operation', async () => {
    for (const timeout of [false, true]) {
      const controller = new AbortController()
      const reason = timeout ? new DOMException('Fixture deadline', 'TimeoutError') : new Error('Fixture cancellation')
      const io = memoryIO({ 'one.py': 'value = 1\n' })
      io.list = async () => { controller.abort(reason); throw reason }
      const result = await exploreRepository('Task', io, decisions(() => true), prompts, limits, controller.signal, () => {})
      expect(result.stopReason).toBe(timeout ? 'timeout' : 'cancelled')
      expect(result.status).toBe('partial')
    }
  })

  it('reports a non-Error host failure without presenting it as completed exploration', async () => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- injected external decision callers may reject non-Error values
    const result = await run({ 'one.py': 'value = 1\n' }, () => Promise.reject('fixture failure'))
    expect(result.stopReason).toBe('host_error')
    expect(result.unresolved).toContain('fixture failure')
  })

  it('keeps a deferred source range and relation target outside the handoff', async () => {
    const decide = decisions((state, question) => state.stage === 'handoff' || state.stage === 'relations' ? false
      : state.stage !== 'directories' || !question.instructions.includes('hidden'))
    const result = await run({ 'src/api.py': 'from hidden.util import calculate\n', 'hidden/util.py': 'value = 1\n' }, decide)
    expect(result.context).toBe('')
    expect(result.selected).toEqual([])
    expect(result.deferred).toContain('hidden/util.py')
  })

  it('marks an unoffered injected decision value unresolved', async () => {
    const decide: Decide = async (_state, questions) => ({ ok: true, error: null, model: limits.model, inputTokens: 1,
      answers: Object.fromEntries(questions.map(question => [question.name, { choice: 'unsupported', probability: null }])) })
    const result = await run({ 'one.py': 'value = 1\n' }, decide)
    expect(result.unresolved).toContain('answer_value:files:file:one.py')
    expect(result.status).toBe('partial')
  })

  it('keeps total usage unknown when a later response reports measured input', async () => {
    const good = decisions(() => true)
    let first = true
    const decide: Decide = async (state, questions, signal, stage) => {
      const result = await good(state, questions, signal, stage)
      if (first) { first = false; return { ...result, inputTokens: null } }
      return result
    }
    const result = await run({ 'src/one.py': 'value = 1\n' }, decide)
    expect(result.stats.jevInputTokens).toBeNull()
    expect(result.stats.jevRequests).toBe(3)
  })

  it.each(['diff', 'read'] as const)('propagates cancellation during %s into partial retained state', async (operation) => {
    const controller = new AbortController()
    const io = memoryIO({ 'one.py': 'value = 1\n' })
    const fail = async (): Promise<never> => { controller.abort(new Error('Fixture stopped')); throw controller.signal.reason }
    if (operation === 'diff') io.diff = fail
    else io.read = fail
    const result = await exploreRepository('Task', io, decisions(() => true), prompts, limits, controller.signal, () => {})
    expect(result.stopReason).toBe('cancelled')
    expect(result.status).toBe('partial')
  })

  it('keeps unresolved directory and handoff answers distinct from explicit deferral', async () => {
    const missing: Decide = async () => ({ ok: true, error: null, model: limits.model, inputTokens: 1, answers: {} })
    const directories = await run({ 'src/one.py': 'value = 1\n' }, missing)
    expect(directories.unresolved).toContain('answer:directories:directory:src:select')
    expect(directories.deferred).toEqual([])
    const good = decisions(() => true)
    const partial: Decide = (state, questions, signal, stage) => stage === 'handoff'
      ? missing(state, questions, signal, stage) : good(state, questions, signal, stage)
    const handoff = await run({ 'one.py': 'value = 1\n' }, partial)
    expect(handoff.unresolved).toContain('answer:handoff:source:one.py:1-1:select')
    expect(handoff.context).toBe('')
  })

  it('treats external Python imports and an empty project profile as observed data', async () => {
    const result = await run({ 'README.md': '', 'one.py': 'import external_library\nclass\n' })
    expect(result.status).toBe('complete')
    expect(result.locations).toContainEqual({ path: 'one.py', startLine: 1, endLine: 2, role: 'modify', symbols: ['class'] })
    expect(result.stats.loadedFiles).toBe(2)
  })
})

it('runs independent operations concurrently and drains started work on failure', async () => {
  let active = 0
  let maximum = 0
  const barrier = Promise.withResolvers<undefined>()
  const finished: number[] = []
  await expect(mapConcurrent([1, 2, 3, 4], 2, async (item) => {
    active++
    maximum = Math.max(maximum, active)
    if (active === 2) barrier.resolve(undefined)
    await barrier.promise
    await Promise.resolve()
    active--
    finished.push(item)
    if (item === 1) throw new Error('fixture failure')
    return item
  })).rejects.toThrow('fixture failure')
  expect(maximum).toBe(2)
  expect(active).toBe(0)
  expect(finished.sort()).toEqual([1, 2])
})
