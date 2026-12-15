/** Independent Jev exploration before a fresh root agent's first model generation. @module */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage, ContextFormed } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { z } from 'zod'
import { Config, validateConfig } from './config.ts'
import { createDecisionClient } from './client.ts'
import { exploreRepository, mapConcurrent } from './engine.ts'
import { loadPrompts } from './prompts.ts'
import type { ExplorationIO, ExplorationRunId, Trace } from './types.ts'

/** Cordis plugin identity. */
export const name = 'repository-exploration'
/** Host capabilities are required independently of decision-routing. */
export const inject = ['fs', 'shell', 'workingDirectory', 'agents', 'sandboxPolicy']
/** Explicit model, paths, and resource limits. */
export { Config } from './config.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Read-only source evidence selected by the host's native decision workflow. */
    'repository-exploration': { kind: 'repository-exploration' } & ContextFormed
  }
}
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Exploration facts are log-only and never replayed as tool executions. */
    'plugin:repository-exploration/trace': { runId: ExplorationRunId; kind: string; data: import('@deepseek-ai/dsh-util-values').JsonValue }
  }
}

function text(message: UserMessage): string {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

function hostIO(ctx: Context, agent: Agent, trace: Trace, config: Config): ExplorationIO {
  const cwd = ctx.workingDirectory.get(agent.session)
  const root = ctx.fs.resolve(cwd)
  const target = async (path: string, signal: AbortSignal) => {
    const resolved = await ctx.fs.resolve(path, { cwd, signal })
    if (!ctx.fs.contains(await root, resolved)) throw new Error(`outside_repository:${path}`)
    return resolved
  }
  return {
    async list(path, signal) {
      const parent = await target(path, signal)
      const entries = await ctx.fs.listDir(parent, signal)
      return await mapConcurrent(entries, config.concurrency, async (entry) => {
        const childPath = path === '.' ? entry.name : `${path}/${entry.name}`
        const info = await ctx.fs.lstat(childPath, { cwd }, signal)
        return { name: entry.name, kind: info?.type === 'symlink' ? 'other' as const : entry.type, bytes: entry.size ?? null }
      })
    },
    async read(path, maxBytes, signal) {
      const resolved = await target(path, signal)
      const bytes = await ctx.fs.readBytes(resolved, signal, maxBytes)
      if (bytes.includes(0)) throw new Error(`binary_file:${path}`)
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    },
    async diff(signal) {
      const execute = async (command: string, stdoutMaxBytes?: number) => {
        const spec = ctx.shell.resolve({ command, stdoutMaxBytes, workdir: cwd, signal,
          env: { GIT_OPTIONAL_LOCKS: '0' }, sandboxPolicy: ctx.sandboxPolicy.resolve({ session: agent.session }) })
        trace('operation', { operation: 'git_diff', policy: spec.sandboxPolicy, command })
        return { result: await (await ctx.shell.execute(spec)).result(), stdoutMaxBytes: spec.stdoutMaxBytes }
      }
      const git = 'git -c core.fsmonitor=false -c status.renames=false'
      const names = await execute(`${git} diff --no-renames --name-only -z HEAD -- .`)
      const settled = (result: typeof names.result): boolean => result.exitCode === 0
        && !result.stdout.truncated && !result.timedOut && !result.aborted
      if (!settled(names.result)) return { text: '', status: 'unavailable', complete: false, error: names.result.stderr.text }
      const protectedPatterns = config.protectedFilePatterns.map(pattern => new RegExp(pattern, 'i'))
      const allowed = (path: string): boolean => !path.split('/').slice(0, -1)
        .some(part => config.excludedDirectoryNames.includes(part)) && !protectedPatterns.some(pattern => pattern.test(path))
      const status = await execute(`${git} status --porcelain=v1 -z --untracked-files=normal`)
      if (!settled(status.result)) return { text: '', status: 'unavailable', complete: false, error: status.result.stderr.text }
      const statusLines = status.result.stdout.text.split('\0').filter(line => line && allowed(line.slice(3)))
      let text = ''
      let complete = true
      for (const line of statusLines) {
        const prefix = text ? '' : 'Working-tree paths\n'
        const entry = prefix + line + '\n'
        if (Buffer.byteLength(text + entry) > names.stdoutMaxBytes) { complete = false; break }
        text += entry
      }
      for (const path of names.result.stdout.text.split('\0').filter(Boolean)) {
        if (!allowed(path)) { trace('excluded', { path, reason: 'protected_diff_path' }); continue }
        const remaining = names.stdoutMaxBytes - Buffer.byteLength(text)
        if (remaining <= 0) { complete = false; break }
        const quoted = `'${path.replaceAll("'", "'\\''")}'`
        const patch = await execute(`${git} --literal-pathspecs diff --no-renames --no-ext-diff --no-textconv HEAD -- ${quoted}`, remaining)
        text += patch.result.stdout.text
        if (!settled(patch.result)) { complete = false; break }
      }
      return { text, status: 'observed', complete, error: complete ? null : 'git_diff_incomplete' }
    },
  }
}

/**
 * Register a source-context producer under each fresh root agent's lifecycle.
 * @param ctx - host context owning the plugin.
 * @param config - explicit model, native service and exploration budgets.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  validateConfig(config)
  if (!config.enabled) return
  if (!process.env[config.apiKeyEnv]?.trim()) throw new Error(`Missing Jev credential environment variable ${config.apiKeyEnv}`)
  const prompts = await loadPrompts(config.promptsDirectory)
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('Repository exploration plugin disposed')) })
  mkdirSync(config.auditDirectory, { recursive: true, mode: 0o700 })
  ctx.on('agent/created', ({ agent, source }) => {
    if (source !== 'startup' || agent.session.header.origin === 'subagent' || agent.session.header.isSeeded) return
    let started = false
    ctx.effect(() => agent.ctx.on('agent/pre-step', async ({ messages, turn, step, signal }, next) => {
      const proposal = await next()
      if (proposal.kind === 'reject' || started || turn !== 1 || step !== 1) return proposal
      const task = messages.filter(message => message.source.kind === 'user').map(text).join('\n\n')
      if (!task.trim()) return proposal
      started = true
      const runId = brandString<ExplorationRunId>(randomUUID())
      const directory = join(config.auditDirectory, runId)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      let sequence = 0
      const trace: Trace = (kind, data) => {
        const value = z.json().parse(JSON.parse(JSON.stringify(data)))
        const record = { sequence: ++sequence, time: Date.now(), kind, data: value }
        appendFileSync(join(directory, 'trajectory.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 })
        writeFileSync(join(directory, `${String(sequence).padStart(5, '0')}-${kind}.json`), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
        appendPluginRecord(agent.session, 'plugin:repository-exploration/trace', { runId, kind, data: value })
      }
      trace('host_start', { sessionId: agent.id, originalTask: task, mainModelCallsMadeByModule: 0, prompts })
      const deadline = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(config.timeoutMs)])
      const result = await ctx.agents.withInitiator(agent, () => exploreRepository(task, hostIO(ctx, agent, trace, config),
        createDecisionClient(config, trace), prompts, config, deadline, trace))
      writeFileSync(join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
      writeFileSync(join(directory, 'main-agent-context.md'), result.context, { mode: 0o600 })
      if (signal.aborted) throw signal.reason
      if (lifetime.signal.aborted) return proposal
      if (!result.context) return proposal
      const contextMessage = createUserMessage({ source: { kind: 'repository-exploration', form: 'instructions' },
        content: [{ type: 'text', text: result.context }] })
      trace('handoff_prepared', { messageId: contextMessage.id,
        textSha256: createHash('sha256').update(result.context).digest('hex'), paths: result.selected.map(block => block.path),
        text: result.context, deliveryStatus: 'pending_model_request' })
      return { ...proposal, messages: [...proposal.messages, contextMessage] }
    }))
  })
}
