/**
 * Settlement policy validation and host-check result parsing.
 */

import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.ts'
import { parseCheckLine, resolveSettlementConfig } from '../src/settlement.ts'

describe('checkpoint settlement policy', () => {
  it('applies documented defaults', () => {
    const resolved = resolveSettlementConfig({ checkpoint: { id: 'cp1', command: 'node host-check.mjs --checkpoint cp1' } })
    expect(resolved.applyTo).toBe('top-level')
    expect(resolved.maxRuns).toBe(4)
    expect(resolved.checkTimeoutMs).toBe(300_000)
    expect(resolved.continueAfterPass).toBe(false)
    expect(resolved.artifactDir).toBeUndefined()
  })

  it('rejects a checkpoint without a command', () => {
    expect(() => resolveSettlementConfig({ checkpoint: { id: 'cp1', command: '  ' } })).toThrow(/command/)
    expect(() => resolveSettlementConfig({ checkpoint: { id: '', command: 'node x' } })).toThrow(/id/)
  })

  it('rejects an unusable budget', () => {
    expect(() => resolveSettlementConfig({
      checkpoint: { id: 'cp1', command: 'node x' },
      budget: { totalTokens: 10, spentTokens: 11 },
    })).toThrow(/spentTokens/)
    expect(() => resolveSettlementConfig({
      checkpoint: { id: 'cp1', command: 'node x' },
      budget: { totalTokens: -1 },
    })).toThrow(/totalTokens/)
  })

  it('validates every checkpoint in a sequence', () => {
    const resolved = resolveSettlementConfig({
      checkpoint: { id: 'cp1', command: 'node cp1' },
      sequence: [
        { id: 'cp1', command: 'node cp1' },
        { id: 'cp2', command: 'node cp2' },
      ],
    })
    expect(resolved.sequence?.map(entry => entry.id)).toEqual(['cp1', 'cp2'])
    expect(() => resolveSettlementConfig({
      checkpoint: { id: 'cp1', command: 'node cp1' },
      sequence: [{ id: 'cp2', command: '' }],
    })).toThrow(/sequence\[0\]/)
  })

  it('mounts the policy only when it is enabled', () => {
    const off = resolveConfig({})
    expect(off.settlement).toBeUndefined()
    const on = resolveConfig({
      settlement: {
        enabled: true,
        checkpoint: { id: 'cp1', command: 'node host-check.mjs --checkpoint cp1' },
      },
    })
    expect(on.settlement?.checkpoint.id).toBe('cp1')
  })
})

describe('host check result parsing', () => {
  const line = (value: unknown): string => `noise\nHOST-CHECK-RESULT ${JSON.stringify(value)}\nmore noise`

  it('reads the last result line', () => {
    const parsed = parseCheckLine(line({
      state: 'passed',
      treeDigest: 'abc',
      patchSha256: 'def',
      segments: [{ name: 'target', state: 'passed', exit: 0, seconds: 1, summary: ['Tests 3 passed'] }],
    }))
    expect(parsed?.state).toBe('passed')
    expect(parsed?.treeDigest).toBe('abc')
    expect(parsed?.segments?.[0]?.name).toBe('target')
  })

  it('ignores a malformed or absent line', () => {
    expect(parseCheckLine('nothing here')).toBeUndefined()
    expect(parseCheckLine('HOST-CHECK-RESULT {not json')).toBeUndefined()
    expect(parseCheckLine(line({ state: 'maybe' }))).toBeUndefined()
  })

  it('drops unknown segments but keeps the verdict', () => {
    const parsed = parseCheckLine(line({
      state: 'failed',
      segments: [
        { name: 'target', state: 'failed', exit: 1, seconds: 2, summary: ['target: no'] },
        { name: 'other', state: 'passed', exit: 0, seconds: 1, summary: [] },
      ],
    }))
    expect(parsed?.state).toBe('failed')
    expect(parsed?.segments?.map(segment => segment.name)).toEqual(['target'])
  })
})
