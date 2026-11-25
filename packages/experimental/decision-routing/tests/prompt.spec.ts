/**
 * The parent work-intent prompt: exact rule text, allocated section position,
 * and subagent exclusion.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import {
  registerWorkIntentPrompt,
  WORK_INTENT_PROMPT,
  WORK_INTENT_SECTION,
  workIntentText,
} from '../src/prompt.ts'

describe('parent work-intent prompt', () => {
  it('states the four intent fields and the evidence boundary', () => {
    for (const field of ['goal <', 'scope <', 'expected result <', 'acceptance <']) {
      expect(WORK_INTENT_PROMPT).toContain(field)
    }
    expect(WORK_INTENT_PROMPT).toContain('before the group')
    expect(WORK_INTENT_PROMPT).toContain('"unknown"')
    expect(WORK_INTENT_PROMPT).toContain('not hidden reasoning')
    expect(WORK_INTENT_PROMPT).toContain('without matching evidence')
  })

  it('is empty for a subagent session', () => {
    expect(workIntentText('subagent')).toBe('')
    expect(workIntentText(undefined)).toBe(WORK_INTENT_PROMPT)
  })

  it('registers at the allocated policy position in a real prompt registry', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
      await registerWorkIntentPrompt(ctx)
      const assembly = await ctx.systemPrompt.assemble()
      const section = assembly.sections.find(entry => entry.name === WORK_INTENT_SECTION)
      expect(section).toBeDefined()
      if (section === undefined) return
      expect(section.text).toBe(WORK_INTENT_PROMPT)
      expect(assembly.sections.indexOf(section)).toBeGreaterThan(
        assembly.sections.findIndex(entry => entry.name === 'deployment:persona-prefix'),
      )
      expect(renderPrompt(assembly)).toContain('Work intent: goal')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves a composition without a prompt registry unchanged', async () => {
    const ctx = new Context()
    registerWorkIntentPrompt(ctx)
    expect(ctx.get('systemPrompt')).toBeUndefined()
    await ctx.fiber.dispose()
  })
})
