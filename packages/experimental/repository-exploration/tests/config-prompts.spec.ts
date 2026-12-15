/** Deployment validation and the editable question resources used by the native client. */

import { mkdtemp, readFile, rm, writeFile, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { validateConfig } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { loadPrompts, renderQuestion } from '../src/prompts.ts'

const directory = fileURLToPath(new URL('../src/prompts/', import.meta.url))
const config = { handoffMode: 'source', enabled: true, endpoint: 'https://example.invalid/decision', model: 'fixture-jev',
  apiKeyEnv: 'JEV_FIXTURE_KEY', requestTimeoutMs: 1000, timeoutMs: 5000, promptsDirectory: directory,
  auditDirectory: fileURLToPath(new URL('../audit/', import.meta.url)), concurrency: 2, batchObjects: 2,
  maxRequestBytes: 64000, maxFileBytes: 100000, maxSourceBytes: 1000000, maxChunkBytes: 12000,
  maxHandoffBytes: 8000, maxHandoffIndexBytes: 2000, maxInventoryEntries: 10000, previewLines: 40,
  treeDepth: 2, maxRounds: 4, excludedDirectoryNames: ['.git'], protectedFilePatterns: ['(^|/)\\.env($|\\.)'] } satisfies Config

it('accepts explicit deployment values and all four packaged resources', async () => {
  expect(() => { validateConfig(config) }).not.toThrow()
  const prompts = await loadPrompts(directory)
  expect(prompts.handoff.choices.map(choice => choice.value)).toEqual(['modify', 'context', 'test', 'defer'])
  const question = renderQuestion(prompts.file, { index: 0, path: 'src/example.py', id: 'file:src/example.py' }, 'file_0')
  expect(question.name).toBe('file_0')
  expect(question.instructions).toContain('files[0]')
  expect(question.instructions).not.toContain('{index}')
})

it.each(['concurrency', 'batchObjects', 'maxRequestBytes', 'maxFileBytes', 'maxSourceBytes', 'maxChunkBytes',
  'maxHandoffBytes', 'maxHandoffIndexBytes', 'maxInventoryEntries', 'previewLines', 'treeDepth', 'maxRounds',
  'requestTimeoutMs', 'timeoutMs'] as const)('rejects a non-positive %s before a run starts', (key) => {
  expect(() => { validateConfig({ ...config, [key]: 0 }) }).toThrow(`${key} must be a positive safe integer`)
})

it.each(['model', 'apiKeyEnv'] as const)('rejects an empty %s at load', (key) => {
  expect(() => { validateConfig({ ...config, [key]: ' ' }) }).toThrow(`${key} must be non-empty`)
})

it('rejects invalid transport, resource paths, request geometry, and protection patterns', () => {
  expect(() => { validateConfig({ ...config, endpoint: 'file:///tmp/decision' }) }).toThrow('HTTP or HTTPS')
  expect(() => { validateConfig({ ...config, promptsDirectory: './prompts' }) }).toThrow('promptsDirectory must be absolute')
  expect(() => { validateConfig({ ...config, auditDirectory: './audit' }) }).toThrow('auditDirectory must be absolute')
  expect(() => { validateConfig({ ...config, maxChunkBytes: config.maxRequestBytes }) }).toThrow('leave room for shared state')
  expect(() => { validateConfig({ ...config, protectedFilePatterns: ['['] }) }).toThrow()
})

it('loads a manual instruction edit and refuses unsupported action values', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-jev-prompts-'))
  try {
    await cp(directory, temporary, { recursive: true })
    const file = join(temporary, '02.file-reading.json')
    const original = JSON.parse(await readFile(file, 'utf8')) as { instructions: string }
    original.instructions = 'Inspect files[{index}] for the requested behavior.'
    await writeFile(file, JSON.stringify(original))
    const prompts = await loadPrompts(temporary)
    expect(renderQuestion(prompts.file, { index: 2 }, 'read_2').instructions).toBe('Inspect files[2] for the requested behavior.')
    expect(() => renderQuestion(prompts.file, {}, 'read_2')).toThrow('Missing prompt field index')
    await writeFile(join(temporary, '04.handoff.json'), JSON.stringify({ ...prompts.handoff,
      choices: [{ value: 'execute', description: 'Unsupported operation' }, { value: 'defer', description: 'Defer' }] }))
    await expect(loadPrompts(temporary)).rejects.toThrow('action values do not match')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
