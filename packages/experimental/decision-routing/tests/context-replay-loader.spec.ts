/** Record and replay context through the production Headless child runtime. */

import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { ContextExperimentRun, readContextDispatch } from '../src/context-experiment.ts'
import { startDecisionServer } from './fixtures/server.ts'

function choice(name: string, yes: string, no: string) {
  return { type: 'choice', name, choice: yes, probabilities: [{ value: yes, probability: 1 }, { value: no, probability: 0 }] }
}

async function onlyRun(directory: string): Promise<string> {
  const [run, ...others] = await readdir(directory)
  if (run === undefined || others.length !== 0) throw new Error('Expected one captured dispatch')
  return join(directory, run)
}

it('scores captured tool results, delivers the assembled message, and replays the same child with a recent baseline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-replay-'))
  let routeCount = 0
  const server = await startDecisionServer((body) => {
    const questions = body['questions'] as readonly { name: string }[]
    if (questions.some(question => question.name === 'execution')) {
      routeCount += 1
      const first = routeCount === 1
      return { status: 200, body: { answers: [choice('execution', first ? 'strong' : 'cheap', first ? 'cheap' : 'strong')] } }
    }
    const state = JSON.parse(String(body['input'])) as {
      units: readonly { id: string; source: { paths: readonly string[] } }[]
    }
    return { status: 200, body: {
      answers: state.units.map((unit) => {
        const useful = unit.source.paths.includes('probe.txt')
        return choice(unit.id, useful ? 'yes' : 'no', useful ? 'no' : 'yes')
      }),
      usage: { input_tokens: 35 },
    } }
  })
  const run = async (cwd: string, name: string, selector: 'jev' | 'recent', replay?: string) => await runLoaderSmoke({
    label: `context pipeline ${name}`, cwd,
    binScript: fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url)),
    configPath: fileURLToPath(new URL('./fixtures/task-package.patch.yml', import.meta.url)),
    tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
    mode: 'src', env: {
      DSH_HOME: join(root, `${name}-home`), DSH_AGENTS_HOME: join(root, `${name}-agents`),
      DECISION_ROUTING_PIPELINE_TEST: '1', DECISION_ROUTING_PACKAGE_TEST: '1',
      DECISION_ROUTING_MOCK_TOOL_CALL: replay === undefined ? '1' : undefined,
      DECISION_ROUTING_PROTOCOL: 'aixdecision',
      DECISION_ROUTING_API_KEY: 'test-key', DECISION_ROUTING_ENDPOINT: server.url,
      DECISION_ROUTING_LLM_LOG: join(root, `${name}-llm.jsonl`),
      DECISION_ROUTING_SESSION_LOG_DIR: join(root, `${name}-sessions`),
      DECISION_ROUTING_EXECUTION_LOG: join(root, `${name}-execution.jsonl`),
      DECISION_ROUTING_DELEGATION_LOG: join(root, `${name}-delegation.jsonl`),
      DECISION_ROUTING_PIPELINE_ARTIFACTS: join(root, name),
      DECISION_ROUTING_PIPELINE_SELECTOR: selector,
      DECISION_ROUTING_PIPELINE_REPLAY: replay,
    },
  })
  try {
    const workspace = join(root, 'source')
    await mkdir(workspace)
    await writeFile(join(workspace, 'probe.txt'), 'PARENT OBSERVED: keep the parser signature.\n')
    await writeFile(join(workspace, 'unrelated.txt'), 'UNRELATED: theme colors.\n')
    const capture = await run(workspace, 'captured', 'jev')
    expect(capture.stdout, capture.stderr).toContain('fixture answer')
    expect(server.requests).toHaveLength(3)
    const directory = await onlyRun(join(root, 'captured'))
    const snapshotPath = join(directory, 'dispatch.json')
    const snapshot = readContextDispatch(snapshotPath)
    expect(snapshot.package).toMatchObject({
      goal: 'Fix the probe parser.', instructions: ['Inspect the parser contract with read access.'],
      deliverable: 'Report the parser constraint.',
    })
    expect(snapshot.trajectory.map(record => record.seq).every(seq => seq <= snapshot.cutSeq)).toBe(true)
    expect(await readFile(join(directory, 'workspace', 'probe.txt'), 'utf8')).toContain('PARENT OBSERVED')
    const selection = JSON.parse(await readFile(join(directory, 'selection.json'), 'utf8')) as {
      request: { state: unknown }
      exchange: { responseBody: string }
      selectedIds: readonly string[]
    }
    expect(selection.request.state).toMatchObject({ subtask: snapshot.package })
    expect(JSON.parse(selection.exchange.responseBody)).toMatchObject({ usage: { input_tokens: 35 } })
    expect(selection.selectedIds).toHaveLength(1)
    const handoff = await readFile(join(directory, 'handoff.txt'), 'utf8')
    expect(handoff).toContain('PARENT OBSERVED: keep the parser signature.')
    expect(handoff).toContain('PRIVATE ORIGINAL TASK')
    expect(handoff).toContain('Inspect the parser contract with read access.')
    expect(handoff).not.toContain('UNRELATED: theme colors.')
    const delivery: unknown = JSON.parse(await readFile(join(directory, 'delivery.json'), 'utf8'))
    expect(delivery).toMatchObject({
      handoffMatches: true,
      handoff: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: handoff }],
    })

    const restored = join(root, 'restored')
    await cp(join(directory, 'workspace'), restored, { recursive: true })
    const replay = await run(restored, 'replayed', 'recent', snapshotPath)
    expect(replay.stdout, replay.stderr).toContain('fixture answer')
    expect(server.requests).toHaveLength(3)
    const replayDirectory = await onlyRun(join(root, 'replayed'))
    const replayText = await readFile(join(replayDirectory, 'handoff.txt'), 'utf8')
    expect(replayText).toContain('UNRELATED: theme colors.')
    expect(replayText).not.toContain('PARENT OBSERVED: keep the parser signature.')
    expect(replayText).toContain('Inspect the parser contract with read access.')
    expect(readContextDispatch(join(replayDirectory, 'dispatch.json'))).toEqual(snapshot)
    const replayLlm = await readFile(join(root, 'replayed-llm.jsonl'), 'utf8')
    expect(replayLlm).toContain('"model":"candidate-model"')
    expect(replayLlm).not.toContain('decision-task-package')

    await writeFile(join(restored, 'probe.txt'), 'drift')
    expect(() => ContextExperimentRun.capture(restored, {
      directory: join(root, 'invalid'), maxWorkspaceBytes: 4096, maxWorkspaceEntries: 10,
    }, snapshot.workspaceDigest)).toThrow('Replay workspace differs')
    expect(await readdir(join(root, 'invalid'))).toEqual([])
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, LOADER_SMOKE_TEST_TIMEOUT_MS * 2)
