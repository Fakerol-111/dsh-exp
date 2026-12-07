/** Requirements choices through the native Decision adapter and Headless tool loop. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { expect, it, vi } from 'vitest'
import type { NativeDecisionResult } from '../src/alibaba.ts'
import { chooseRequirementOption } from '../src/clarification.ts'
import { startDecisionServer } from './fixtures/server.ts'

const input = {
  userTask: 'Generate a report for a CI step that reads it with jq.',
  question: 'Which format should the report use?',
  observations: 'The consumer runs jq.',
  options: [
    { label: 'Markdown', description: 'A human-readable table.' },
    { label: 'JSON', description: 'A JSON array.' },
  ],
}
const limits = { maxStateBytes: 8192, minProbability: 0.85 }

function decision(choice: string, probabilities: Record<string, number>): NativeDecisionResult {
  return { kind: 'success', answers: { requirement_option: { type: 'choice', choice, probabilities } } }
}

it.each([
  [decision('option_2', { option_2: 0.6, option_1: 0.4 }), 'insufficient_probability'],
  [decision('option_2', { option_2: 0.9, ask_user: 0.9 }), 'insufficient_probability'],
  [decision('other', { other: 1 }), 'malformed_response'],
  [decision('ask_user', { ask_user: 1 }), 'user_input_needed'],
  [{ kind: 'failure', reason: 'timeout' } as const, 'timeout'],
] as const)('hands unresolved choices back to the user despite the Decision outcome %#', async (result, reason) => {
  await expect(chooseRequirementOption(input, limits, async () => result)).resolves.toMatchObject({ status: 'ask_user', reason })
})

it('preserves the supplied task and options under a byte budget', async () => {
  const decide = vi.fn(async () => decision('option_2', { option_1: 0.1, option_2: 0.85, ask_user: 0.05 }))
  await expect(chooseRequirementOption(input, { ...limits, maxStateBytes: 1 }, decide))
    .resolves.toMatchObject({ status: 'ask_user', reason: 'state_too_large' })
  expect(decide).not.toHaveBeenCalled()
  await expect(chooseRequirementOption(input, limits, decide)).resolves.toMatchObject({ status: 'selected', selected: 'JSON' })
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({
    state: expect.objectContaining({ user_task: input.userTask, question: input.question }),
    questions: { requirement_option: expect.objectContaining({
      criteria: { option_1: 'Markdown', option_2: 'JSON', ask_user: 'The user must decide or provide missing information.' },
    }) },
  }))
})

it.each(['option_2', 'ask_user'] as const)('delivers the %s decision to the next model step through Headless', async (choice) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-clarification-'))
  const server = await startDecisionServer(() => ({
    status: 200,
    body: { answers: [{
      type: 'choice', name: 'requirement_option', choice,
      probabilities: [
        { value: 'option_1', probability: 0.01 },
        { value: 'option_2', probability: choice === 'option_2' ? 0.98 : 0.01 },
        { value: 'ask_user', probability: choice === 'ask_user' ? 0.98 : 0.01 },
      ],
    }] },
  }))
  try {
    const run = await runLoaderSmoke({
      label: `requirements clarification ${choice}`, cwd, mode: 'src',
      binScript: fileURLToPath(new URL('./fixtures/driver.ts', import.meta.url)),
      configPath: fileURLToPath(new URL('./fixtures/clarification.patch.yml', import.meta.url)),
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      env: {
        DECISION_ROUTING_CLARIFICATION_TEST: '1',
        DECISION_ROUTING_API_KEY: 'test-key', DECISION_ROUTING_ENDPOINT: server.url,
        DECISION_ROUTING_LLM_LOG: join(cwd, 'llm.jsonl'),
      },
    })
    expect(server.requests).toHaveLength(1)
    const body = server.requests[0]?.body
    expect(JSON.parse(String(body?.['input']))).toMatchObject({
      user_task: 'Generate the report for a CI step that reads it with jq.',
      agent_observations: 'The consumer runs jq.',
    })
    expect(JSON.parse(run.stdout)).toMatchObject(choice === 'option_2'
      ? { status: 'selected', source: 'jev', selected: 'JSON' }
      : { status: 'ask_user', source: 'jev', reason: 'user_input_needed' })
  } finally {
    await server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
