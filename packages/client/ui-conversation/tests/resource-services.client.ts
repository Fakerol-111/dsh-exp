/**
 * Minimal resource registry and Session Remote namespaces for UI tests that
 * mount the production Conversation apply. No telemetry stream opens here;
 * the production address/provider wiring is covered by
 * `conversation-telemetry-resource.client.spec.ts`.
 */

import type { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'

/**
 * Provide the services the Conversation apply injects before it mounts.
 * @param runtime - slot test runtime about to mount the production apply.
 */
export function provideConversationResources(runtime: SlotTestRuntime): void {
  runtime.ctx.provide('resources', {
    register: () => () => {},
    pin: () => {},
    source: () => { throw new Error('resource source is not used by this suite') },
  } as never)
  runtime.ctx.provide('remote.session', {} as never)
}
