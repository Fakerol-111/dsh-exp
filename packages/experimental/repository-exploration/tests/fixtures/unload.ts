/** Unload the source producer after its Agent-created listener installed the per-Agent hook. */

import { appendFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import * as explorer from '../../src/index.ts'

export const name = 'repository-exploration-unload-fixture'
export const inject = explorer.inject
export const Config = explorer.Config

/**
 * Keep the real Agent alive while disposing the feature before its first step.
 * @param ctx - fixture context with production host services.
 * @param config - complete exploration configuration.
 */
export async function apply(ctx: Context, config: explorer.Config): Promise<void> {
  const feature = ctx.plugin(explorer, config)
  await feature.await()
  ctx.on('agent/created', async ({ source }) => {
    if (source !== 'startup') return
    await feature.dispose()
    const path = process.env['REPOSITORY_EXPLORATION_UNLOAD_LOG']
    if (!path) throw new Error('Missing fixture unload log')
    appendFileSync(path, JSON.stringify({ featureDisposed: true }) + '\n')
  })
}
