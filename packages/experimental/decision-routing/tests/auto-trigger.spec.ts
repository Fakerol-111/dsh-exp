/**
 * Host trigger rules for automatic execution routing: which pending calls may
 * produce one Decision, and which facts keep the parent working without one.
 */

import { describe, expect, it } from 'vitest'
import { autoTriggerSkip } from '../src/auto.ts'

/** One pending-call fact set; overrides exercise individual rules. */
function facts(overrides: Partial<Parameters<typeof autoTriggerSkip>[0]> = {}) {
  return {
    nested: false,
    origin: undefined,
    tool: 'write',
    arguments: { file_path: 'notes.txt', content: 'x' },
    earlier: () => [] as readonly string[],
    ...overrides,
  }
}

describe('automatic trigger rules', () => {
  it('permits a model-direct write call in a parent Session with no earlier writer', () => {
    expect(autoTriggerSkip(facts())).toBeUndefined()
    expect(autoTriggerSkip(facts({ earlier: () => ['read', 'grep'] }))).toBeUndefined()
  })

  it('rejects a nested dispatch owned by another executor', () => {
    expect(autoTriggerSkip(facts({ nested: true }))).toBe('nested_dispatch')
  })

  it('rejects a delegated child Session', () => {
    expect(autoTriggerSkip(facts({ origin: 'subagent' }))).toBe('subagent_session')
  })

  it('rejects every tool that cannot write the workspace', () => {
    for (const tool of ['read', 'grep', 'glob', 'bash']) {
      expect(autoTriggerSkip(facts({ tool }))).toBe('not_a_writer')
    }
  })

  it('rejects an editor view and accepts the same tool writing a file', () => {
    expect(autoTriggerSkip(facts({
      tool: 'str_replace_editor',
      arguments: { command: 'view', path: 'notes.txt' },
    }))).toBe('editor_view')
    expect(autoTriggerSkip(facts({
      tool: 'str_replace_editor',
      arguments: { command: 'str_replace', path: 'notes.txt' },
    }))).toBeUndefined()
  })

  it('rejects a call the assistant message does not make visible', () => {
    expect(autoTriggerSkip(facts({ earlier: () => undefined }))).toBe('call_not_visible')
  })

  it('rejects a call with a sibling writer ahead of it in the same batch', () => {
    expect(autoTriggerSkip(facts({ earlier: () => ['read', 'write'] }))).toBe('earlier_writer')
    expect(autoTriggerSkip(facts({ earlier: () => ['pwsh'] }))).toBe('earlier_writer')
  })
})
