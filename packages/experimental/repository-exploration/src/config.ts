/** Explicit deployment configuration for the independent repository explorer. */

import { isAbsolute } from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { ExplorationLimits } from './types.ts'

/** Native service, editable prompt path, audit path, and bounded exploration resources. */
export interface Config extends ExplorationLimits {
  /** Opt in to the first-request source producer. */
  enabled?: boolean
  /** Absolute HTTP or HTTPS native decision endpoint. */
  endpoint: string
  /** Environment variable containing the native service's bearer credential. */
  apiKeyEnv: string
  /** Per-request deadline in milliseconds, including reading the complete response. */
  requestTimeoutMs: number
  /** Whole-exploration deadline in milliseconds, retaining already selected evidence. */
  timeoutMs: number
  /** Absolute prompt directory in the Harness process's local filesystem. */
  promptsDirectory: string
  /** Absolute private audit directory in the Harness process's local filesystem. */
  auditDirectory: string
}

/** Loader validation keeps deployment-varying values explicit. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  handoffMode: z.union(['source', 'locations']).default('source'),
  endpoint: z.string().required(), model: z.string().required(), apiKeyEnv: z.string().required(),
  requestTimeoutMs: z.number().step(1).min(1).required(), timeoutMs: z.number().step(1).min(1).required(),
  promptsDirectory: z.string().required(), auditDirectory: z.string().required(),
  concurrency: z.number().step(1).min(1).required(), batchObjects: z.number().step(1).min(1).required(),
  maxRequestBytes: z.number().step(1).min(1).required(), maxFileBytes: z.number().step(1).min(1).required(),
  maxSourceBytes: z.number().step(1).min(1).required(), maxChunkBytes: z.number().step(1).min(1).required(),
  maxHandoffBytes: z.number().step(1).min(1).required(), maxInventoryEntries: z.number().step(1).min(1).required(),
  maxHandoffIndexBytes: z.number().step(1).min(1).required(),
  previewLines: z.number().step(1).min(1).required(), maxRounds: z.number().step(1).min(1).required(),
  treeDepth: z.number().step(1).min(1).required(),
  excludedDirectoryNames: z.array(z.string()).required(), protectedFilePatterns: z.array(z.string()).required(),
})

/**
 * Validate direct callers and contextual constraints at plugin load.
 * @param config - explicitly configured deployment.
 */
export function validateConfig(config: Config): void {
  for (const key of ['model', 'apiKeyEnv'] as const)
    if (!config[key].trim()) throw new Error(`repository-exploration ${key} must be non-empty`)
  const url = new URL(config.endpoint)
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('repository-exploration endpoint must use HTTP or HTTPS')
  for (const key of ['promptsDirectory', 'auditDirectory'] as const)
    if (!isAbsolute(config[key])) throw new Error(`repository-exploration ${key} must be absolute`)
  for (const key of ['requestTimeoutMs', 'timeoutMs', 'concurrency', 'batchObjects', 'maxRequestBytes',
    'maxFileBytes', 'maxSourceBytes', 'maxChunkBytes', 'maxHandoffBytes', 'maxHandoffIndexBytes', 'maxInventoryEntries', 'previewLines', 'treeDepth', 'maxRounds'] as const)
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`repository-exploration ${key} must be a positive safe integer`)
  if (config.maxChunkBytes >= config.maxRequestBytes) throw new Error('maxChunkBytes must leave room for shared state and questions')
  for (const pattern of config.protectedFilePatterns) new RegExp(pattern)
}
