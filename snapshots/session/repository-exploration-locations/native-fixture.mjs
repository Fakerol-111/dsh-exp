/** Keyless external decision and Git responses with fixed telemetry clocks. */

import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as exploration from '../../../packages/experimental/repository-exploration/src/index.ts'

export const name = 'repository-exploration-snapshot'
export const inject = exploration.inject

/** Mount the production source producer after its external service substitute is ready. */
export async function apply(ctx) {
  const key = process.env.JEV_SNAPSHOT_KEY
  const fetch = globalThis.fetch
  const dateNow = Date.now
  const performanceNow = Object.getOwnPropertyDescriptor(performance, 'now')
  const previousPath = process.env.PATH
  const binaries = join(process.cwd(), '.snapshot-patches', 'external-git')
  mkdirSync(binaries, { recursive: true })
  writeFileSync(join(binaries, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  let decisions = 0
  ctx.effect(() => {
    process.env.JEV_SNAPSHOT_KEY = 'fixture-key'
    process.env.PATH = binaries + ':' + previousPath
    Date.now = () => 1792108800000
    Object.defineProperty(performance, 'now', { configurable: true, value: () => 0 })
    globalThis.fetch = async (input, options) => {
      if (String(input) !== 'https://snapshot.invalid/jev') return fetch(input, options)
      decisions++
      const body = JSON.parse(String(options.body))
      return new Response(JSON.stringify({ model: body.model, answers: body.questions.map(question => ({
        type: 'choice', name: question.name, choice: question.choices[0].value,
      })), usage: { input_tokens: 17, output_tokens: 0 } }), { headers: { 'content-type': 'application/json' } })
    }
    return () => {
      globalThis.fetch = fetch
      Date.now = dateNow
      if (key === undefined) delete process.env.JEV_SNAPSHOT_KEY
      else process.env.JEV_SNAPSHOT_KEY = key
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (performanceNow === undefined) Reflect.deleteProperty(performance, 'now')
      else Object.defineProperty(performance, 'now', performanceNow)
    }
  }, 'repository exploration external fixture')
  ctx.on('llm/stream', (options, next) => {
    if (decisions !== 3) throw new Error('Snapshot requires directory, file, and source decisions')
    const contexts = options.messages.filter(message => message.source?.kind === 'repository-exploration')
    const source = contexts.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text)).join('\n')
    if (contexts.length !== 1 || !source.includes('- src/total.py:1-2\n') || source.includes('def round_total'))
      throw new Error('Snapshot requires selected locations without source in the main request')
    return next()
  })
  const promptsDirectory = join(process.cwd(), '.snapshot-patches', 'jev-prompts')
  mkdirSync(promptsDirectory, { recursive: true })
  const originals = fileURLToPath(new URL('../../../packages/experimental/repository-exploration/src/prompts/', import.meta.url))
  for (const file of ['01.directory.json', '02.file-reading.json', '03.follow-relation.json', '04.handoff.json'])
    copyFileSync(join(originals, file), join(promptsDirectory, file))
  const feature = ctx.plugin(exploration, { enabled: true, handoffMode: 'locations', endpoint: 'https://snapshot.invalid/jev', model: 'fixture-jev',
    apiKeyEnv: 'JEV_SNAPSHOT_KEY', requestTimeoutMs: 1000, timeoutMs: 5000, promptsDirectory,
    auditDirectory: join(process.cwd(), '.dsh', 'exploration-audit'), concurrency: 2, batchObjects: 2,
    maxRequestBytes: 65536, maxFileBytes: 100000, maxSourceBytes: 1000000, maxChunkBytes: 12000,
    maxHandoffBytes: 8000, maxHandoffIndexBytes: 2000, maxInventoryEntries: 1000, previewLines: 40,
    treeDepth: 2, maxRounds: 4, excludedDirectoryNames: ['.git', '.dsh', '.agents', '.snapshot-patches'],
    protectedFilePatterns: ['(^|/)\\.env($|\\.)'] })
  await feature.await()
}
