/**
 * Production telemetry wiring: the real ResourceRegistry resolves the
 * production address to the production provider, so the protocol key, the
 * address host the registry lower-cases, and `observeConversationTelemetry`
 * agree. A component-level mock cannot prove that agreement.
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionConversationTelemetryValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { protocolOf, ResourceRegistry } from '../../resources/src/client/resources.ts'
import {
  conversationTelemetryAddress,
  conversationTelemetryResourceProvider,
  parseConversationTelemetryAddress,
} from '../src/client/usage/telemetry.ts'

const ROOT = brandString<SessionId>('telemetry-root')
const OTHER = brandString<SessionId>('telemetry-other')

const VALUE: SessionConversationTelemetryValue = {
  sessionId: ROOT,
  asOfSeq: 7,
  usage: {
    rootSessionId: ROOT,
    models: [],
    unattributed: {
      root: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
      delegated: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    },
    children: [],
    externalUncovered: 0,
    unavailableChildren: 0,
    persistedDiscovery: 'complete',
  },
  taskRuns: [],
  decisions: [],
}

interface FakeRemote {
  readonly calls: { readonly sessionId: SessionId }[]
  readonly signals: AbortSignal[]
  readonly observeConversationTelemetry: (
    request: { readonly sessionId: SessionId },
    signal: AbortSignal,
  ) => AsyncIterable<{ readonly type: 'snapshot'; readonly value: SessionConversationTelemetryValue }>
}

/** A Remote stream that publishes one snapshot and ends when the consumer aborts. */
function fakeRemote(): FakeRemote {
  return {
    calls: [],
    signals: [],
    async *observeConversationTelemetry(request, signal) {
      this.calls.push(request)
      this.signals.push(signal)
      yield { type: 'snapshot', value: VALUE }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    },
  }
}

function bench() {
  const ctx = new Context()
  const registry = new ResourceRegistry(ctx)
  const remote = fakeRemote()
  const dispose = registry.register(
    conversationTelemetryResourceProvider(remote as never),
  )
  onTestFinished(async () => {
    dispose()
    await ctx.fiber.dispose()
  })
  return { ctx, registry, remote }
}

describe('conversation telemetry resource', () => {
  it('resolves the production address to the production provider', async () => {
    const { registry, remote } = bench()
    const address = conversationTelemetryAddress(ROOT)
    // The registry reads the address host lower-cased; the protocol key is
    // that same spelling, so this must not be camel case.
    expect(protocolOf(address)).toBe('conversation-telemetry')
    expect(parseConversationTelemetryAddress(address)).toBe(ROOT)

    const unsubscribe = registry.source(address).subscribe(() => {})
    await vi.waitFor(() => {
      expect(registry.source(address).getSnapshot()).toMatchObject({ status: 'live', value: VALUE })
    })
    expect(remote.calls).toEqual([{ sessionId: ROOT }])
    expect(remote.signals[0]?.aborted).toBe(false)

    unsubscribe()
    await vi.waitFor(() => { expect(remote.signals[0]?.aborted).toBe(true) })
    expect(registry.source(address).getSnapshot()).toMatchObject({ status: 'loading', value: undefined })
  })

  it('ends the old conversation stream when the consumer switches addresses', async () => {
    const { registry, remote } = bench()
    const first = conversationTelemetryAddress(ROOT)
    const second = conversationTelemetryAddress(OTHER)

    const releaseFirst = registry.source(first).subscribe(() => {})
    await vi.waitFor(() => { expect(remote.calls).toHaveLength(1) })

    releaseFirst()
    const releaseSecond = registry.source(second).subscribe(() => {})
    await vi.waitFor(() => { expect(remote.calls).toHaveLength(2) })

    expect(remote.signals[0]?.aborted).toBe(true)
    expect(remote.calls[1]).toEqual({ sessionId: OTHER })
    expect(remote.signals[1]?.aborted).toBe(false)
    releaseSecond()
  })

  it('reports a failure frame for an address the provider cannot parse', async () => {
    const { registry, remote } = bench()
    const address = 'dsh-resource://conversation-telemetry/'
    registry.source(address).subscribe(() => {})
    await vi.waitFor(() => {
      expect(registry.source(address).getSnapshot()).toMatchObject({
        status: 'failed',
        failure: { code: 'gateway/bad-request' },
      })
    })
    expect(remote.calls).toHaveLength(0)
  })
})
