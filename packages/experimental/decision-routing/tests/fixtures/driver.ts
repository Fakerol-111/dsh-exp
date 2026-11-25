#!/usr/bin/env node
/** Boot the production headless profile with the Decision routing overlay. */

import { appendFileSync } from 'node:fs'
import { resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { bootProductionProfile } from '../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'
import { onHangStarted } from './hang-signal.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('decision-routing driver requires a config path')

const cancelOnHang = process.env['DECISION_ROUTING_CANCEL_ON_HANG'] === '1'
const hangLog = process.env['DECISION_ROUTING_HANG_LOG']
if (cancelOnHang && (hangLog === undefined || hangLog === '')) {
  throw new Error('decision-routing driver requires DECISION_ROUTING_HANG_LOG to cancel on a hang')
}

const exit = Promise.withResolvers<number>()
const ctx = await bootProductionProfile({
  binName: 'decision-routing-e2e',
  profile: 'headless',
  overlayPaths: [resolveConfigPath(configPath, undefined)],
  prepare(root) {
    root.provide('headlessStartup', {
      task: process.env['DECISION_ROUTING_TASK'] ?? 'do the thing',
      json: false,
    })
    root.provide('appExit', (code: number) => { exit.resolve(code) })
    if (cancelOnHang && hangLog !== undefined) {
      onHangStarted((model) => {
        // The mock adapter has already returned its never-settling lookup and the
        // Decision deadline is running; cancel on the next event-loop turn.
        setImmediate(() => {
          appendFileSync(hangLog, `${JSON.stringify({ event: 'cancel', model })}\n`)
          void root.fiber.dispose()
          // Disposing the tree removes the runner's context; if its own failure
          // path cannot request exit, the driver terminates with the same code.
          setTimeout(() => { exit.resolve(1) }, 100)
        })
      })
    }
    const cancelAfter = process.env['DECISION_ROUTING_CANCEL_AFTER_MS']
    if (cancelAfter !== undefined && cancelAfter !== '') {
      setTimeout(() => {
        void root.fiber.dispose()
        // Disposing the tree removes the runner's context; if its own failure
        // path cannot request exit, the driver terminates with the same code.
        setTimeout(() => { exit.resolve(1) }, 100)
      }, Number(cancelAfter))
    }
  },
})
const code = await exit.promise
await ctx.fiber.dispose()
process.exitCode = code
