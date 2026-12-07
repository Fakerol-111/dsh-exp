import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSignalTracker } from '../src/signals.ts'

function session(): Session {
  return { header: { cwd: 'C:\\ws' } } as unknown as Session
}

function event<T extends SessionEvent['type']>(type: T, data: Extract<SessionEvent, { type: T }>['data']): SessionEvent {
  return { type, data, seq: 0, time: 0, surfaceOp: 'append' } as unknown as SessionEvent
}

function call(callId: string, name: string, args: Record<string, unknown>): SessionEvent {
  return event('tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } as never)
}

function result(callId: string, text: string, error?: { name: string; code: string }): SessionEvent {
  return event('tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError: error !== undefined,
      id: 'm', createdAt: 0, source: {},
    },
    ...error === undefined ? {} : { error },
  } as never)
}

describe('SessionSignalTracker', () => {
  it('captures completed failing tests and resets the observations for a new turn', () => {
    const s = session()
    const tracker = new SessionSignalTracker(undefined, 4096)
    tracker.observe(s, event('turn/start', { turn: 1 }))
    tracker.observe(s, call('shell', 'bash', { command: 'ls' }))
    tracker.observe(s, result('shell', 'irrelevant listing'))
    tracker.observe(s, call('test', 'bash', { command: 'pnpm test' }))
    tracker.observe(s, result('test', 'FAIL batch.test.ts\n[exit code: 1]'))
    const trajectory = tracker.contextTrajectory(s)
    expect(trajectory.records).toEqual([{
      kind: 'tool_result', seq: 0, callSeq: 0, tool: 'bash', paths: [],
      outcome: 'test_failed', text: 'FAIL batch.test.ts\n[exit code: 1]',
    }])
    tracker.observe(s, event('turn/start', { turn: 2 }))
    expect(tracker.contextTrajectory(s).records).toEqual([])
    expect(trajectory.records).toHaveLength(1)
  })

  it('records changed paths and test counts without retaining bodies', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'write', { file_path: 'src/a.ts', content: 'secret source' }))
    tracker.observe(s, result('c1', 'created src/a.ts'))
    tracker.observe(s, call('c2', 'bash', { command: 'node --test tests' }))
    tracker.observe(s, result('c2', '# tests 4\n# pass 3\n# fail 1\nmore output'))
    const facts = tracker.of(s)
    expect(facts.changedFiles).toEqual(['src/a.ts'])
    expect(facts.lastTestOutcome).toMatchObject({ tool: 'bash', commandClass: 'test', tests: { passed: 3, failed: 1 } })
    expect(JSON.stringify(facts)).not.toContain('secret source')
    expect(JSON.stringify(facts)).not.toContain('more output')
  })

  it('counts only mutations as changed files and keeps paths workspace-relative', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'read', { file_path: 'C:\\ws\\src\\a.ts' }))
    tracker.observe(s, result('c1', 'file contents'))
    expect(tracker.of(s).changedFiles).toEqual([])

    tracker.observe(s, call('c2', 'edit', { file_path: 'C:\\ws\\src\\b.ts', old_string: 'a', new_string: 'b' }))
    tracker.observe(s, result('c2', 'updated'))
    expect(tracker.of(s).changedFiles).toEqual(['src/b.ts'])

    tracker.observe(s, call('c3', 'str_replace_editor', { command: 'view', path: 'C:\\ws\\src\\c.ts' }))
    tracker.observe(s, result('c3', 'view'))
    expect(tracker.of(s).changedFiles).toEqual(['src/b.ts'])
  })

  it('reads pytest summary counts from a wrapped test command', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'pwsh', { command: '.\\runtests.cmd astropy/timeseries/tests/test_sampled.py' }))
    tracker.observe(s, result('c1', 'FAILED astropy/timeseries/tests/test_sampled.py::test_required_columns\n1 failed, 19 passed in 0.07s\n'))
    expect(tracker.of(s).lastTestOutcome).toMatchObject({ tests: { passed: 19, failed: 1 } })

    tracker.observe(s, call('c2', 'pwsh', { command: '.\\runtests.cmd astropy/timeseries/tests' }))
    tracker.observe(s, result('c2', '.............................. [100%]\n30 passed, 2 skipped in 12.40s\n'))
    expect(tracker.of(s).lastTestOutcome).toMatchObject({ tests: { passed: 30, failed: 0 } })
  })

  it('counts consecutive identical errors and resets on success', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'bash', { command: 'npm test' }))
    tracker.observe(s, result('c1', 'fail', { name: 'ToolError', code: 'EXIT_1' }))
    tracker.observe(s, call('c2', 'bash', { command: 'npm test' }))
    tracker.observe(s, result('c2', 'fail', { name: 'ToolError', code: 'EXIT_1' }))
    expect(tracker.of(s).repeatedErrors).toBe(2)
    expect(tracker.of(s).lastError).toEqual({ tool: 'bash', code: 'EXIT_1' })
    tracker.observe(s, call('c3', 'bash', { command: 'npm test' }))
    tracker.observe(s, result('c3', '# pass 5'))
    expect(tracker.of(s).repeatedErrors).toBe(0)
    expect(tracker.of(s).lastError).toBeUndefined()
  })

  it('keeps the newest todo plan and the latest assistant claim', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, event('todo/write', { todos: [
      { content: 'Fix parser', status: 'completed' },
      { content: 'Add regression test', status: 'in_progress' },
    ] } as never))
    tracker.observe(s, event('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Root cause is in parseDuration.' }] },
    } as never))
    expect(tracker.of(s).plan).toEqual([
      { content: 'Fix parser', status: 'completed' },
      { content: 'Add regression test', status: 'in_progress' },
    ])
    expect(tracker.of(s).lastAssistant).toBe('Root cause is in parseDuration.')
  })

  it('keeps the newest reasoning of a parent that writes no visible text', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, event('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Pending body reads must reject with AbortError.' },
          { type: 'tool-call', id: 'c1', name: 'edit', arguments: '{}' },
        ],
      },
    } as never))
    expect(tracker.of(s).lastReasoning).toBe('Pending body reads must reject with AbortError.')
    expect(tracker.of(s).lastAssistant).toBe('')
    tracker.observe(s, event('turn/start', { turn: 2 }))
    expect(tracker.of(s).lastReasoning).toBe('')
  })

  it('replaces the reasoning with the newest response, including an empty one', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, event('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'reasoning', text: 'First plan.' }] },
    } as never))
    tracker.observe(s, event('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
    } as never))
    // The older plan never becomes this response's reasoning.
    expect(tracker.of(s).lastReasoning).toBe('')
  })

  it('retains the complete reasoning instead of a fixed prefix', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    const reasoning = `${'调查'.repeat(600)}END-MARKER`
    tracker.observe(s, event('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'reasoning', text: reasoning }] },
    } as never))
    expect(tracker.of(s).lastReasoning).toBe(reasoning)
  })

  it('records every declared path and the structured subcommand of a settled call', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'str_replace_editor', {
      command: 'view',
      paths: ['C:\\ws\\src\\a.ts', 'src/b.ts'],
    }))
    tracker.observe(s, result('c1', 'ok'))
    const outcome = tracker.of(s).batches[0]?.outcomes[0]
    expect(outcome).toMatchObject({
      tool: 'str_replace_editor',
      paths: ['src/a.ts', 'src/b.ts'],
      path: 'src/a.ts',
      operation: 'view',
      ok: true,
    })
  })

  it('never reads a shell command body as a structured subcommand', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, call('c1', 'pwsh', { command: 'test' }))
    tracker.observe(s, result('c1', 'ok'))
    expect(tracker.of(s).batches[0]?.outcomes[0]?.operation).toBeUndefined()
  })

  it('tracks the step that last wrote the plan and the assistant claim', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, event('step/start', { turn: 1, step: 3 }))
    tracker.observe(s, event('todo/write', { todos: [{ content: 'Investigate', status: 'in_progress' }] } as never))
    expect(tracker.of(s).planStep).toBe(3)
    tracker.observe(s, event('step/start', { turn: 1, step: 9 }))
    tracker.observe(s, event('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Verified with tests.' }] },
    } as never))
    expect(tracker.of(s).claimStep).toBe(9)
    expect(tracker.of(s).planStep).toBe(3)
    tracker.observe(s, event('turn/start', { turn: 2 }))
    expect(tracker.of(s).planStep).toBe(0)
    expect(tracker.of(s).claimStep).toBe(0)
  })

  it('resets plan and claims when a new turn starts', () => {
    const tracker = new SessionSignalTracker()
    const s = session()
    tracker.observe(s, event('todo/write', { todos: [{ content: 'old', status: 'pending' }] } as never))
    tracker.observe(s, event('turn/start', { turn: 2 }))
    expect(tracker.of(s).plan).toEqual([])
    expect(tracker.of(s).lastAssistant).toBe('')
  })
})
