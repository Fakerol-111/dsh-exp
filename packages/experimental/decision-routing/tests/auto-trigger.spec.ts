/**
 * Host trigger rules for automatic execution routing: which calls the host
 * judges, and which calls of one parent response form the judged batch.
 *
 * The trigger rules cover dispatch topology only. No tool name, argument, goal
 * statement, or task property keeps a call away from the boundary.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import { autoTriggerSkip, pendingBatchFor } from '../src/auto.ts'

const TASK = 'Fix the failing unit test.'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** One dispatch-topology fact set. */
function facts(overrides: Partial<Parameters<typeof autoTriggerSkip>[0]> = {}) {
  return { nested: false, origin: undefined, ...overrides }
}

/** Create one real Session with a recorded task. */
async function newSession(): Promise<Session> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create()
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: TASK }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return session
}

/** Publish one assistant message that declared the given tool calls. */
function declare(session: Session, calls: readonly { readonly id: string; readonly name: string; readonly args: string }[]): void {
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: calls.map(call => ({
        type: 'tool-call' as const,
        id: brandString<ToolCallId>(call.id),
        name: call.name,
        arguments: call.args,
      })),
      source: { provider: 'mock', model: 'parent-model' },
    }),
  }, { surfaceOp: 'append' })
}

describe('automatic trigger rules', () => {
  it('permits every direct call of a parent Session regardless of tool or arguments', () => {
    expect(autoTriggerSkip(facts())).toBeUndefined()
  })

  it('rejects a nested dispatch owned by another executor', () => {
    expect(autoTriggerSkip(facts({ nested: true }))).toBe('nested_dispatch')
  })

  it('rejects a delegated child Session', () => {
    expect(autoTriggerSkip(facts({ origin: 'subagent' }))).toBe('subagent_session')
  })
})

describe('pending batch of one parent response', () => {
  it('reads every call the producing assistant message declared, in model order', async () => {
    const session = await newSession()
    declare(session, [
      { id: 'call-1', name: 'read', args: '{"file_path":"notes.txt"}' },
      { id: 'call-2', name: 'edit', args: '{"file_path":"notes.txt"}' },
    ])
    const batch = pendingBatchFor(session, 'call-1', 'read', { file_path: 'notes.txt' })
    expect(batch.complete).toBe(true)
    expect(batch.calls.map(call => [call.callId, call.tool])).toEqual([['call-1', 'read'], ['call-2', 'edit']])
    expect(batch.calls[1]?.arguments).toEqual({ file_path: 'notes.txt' })
  })

  it('uses the arguments the dispatch boundary is preparing for the current call', async () => {
    const session = await newSession()
    declare(session, [
      { id: 'call-1', name: 'write', args: '{"file_path":"old.txt"}' },
      { id: 'call-2', name: 'read', args: '{"file_path":"notes.txt"}' },
    ])
    const batch = pendingBatchFor(session, 'call-1', 'write', { file_path: 'rewritten.txt', content: 'x' })
    expect(batch.calls[0]?.arguments).toEqual({ file_path: 'rewritten.txt', content: 'x' })
  })

  it('falls back to a single incomplete batch when the call is not visible in any assistant message', async () => {
    const session = await newSession()
    declare(session, [{ id: 'call-1', name: 'read', args: '{"file_path":"notes.txt"}' }])
    const batch = pendingBatchFor(session, 'probe', 'write', { file_path: 'probe.txt' })
    expect(batch.complete).toBe(false)
    expect(batch.calls).toEqual([
      { callId: 'probe', tool: 'write', arguments: { file_path: 'probe.txt' } },
    ])
  })

  it('preserves malformed argument text of a sibling call instead of dropping it', async () => {
    const session = await newSession()
    declare(session, [
      { id: 'call-1', name: 'read', args: '{"file_path":"notes.txt"}' },
      { id: 'call-2', name: 'shell', args: '{"command":' },
    ])
    const batch = pendingBatchFor(session, 'call-1', 'read', { file_path: 'notes.txt' })
    expect(batch.complete).toBe(true)
    expect(batch.calls[1]?.arguments).toBe('{"command":')
  })
})
