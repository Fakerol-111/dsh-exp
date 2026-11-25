/**
 * Test-only handshake between the `agent/request` control and the mock adapter:
 * the control marks a model whose request config it rewrote, and the adapter
 * fails preparation only when that final config actually reaches preparation.
 *
 * Both sides run in the same child process and import this module by the same
 * resolved URL, so the module-level state is the one shared channel.
 */

const rewritten = new Set<string>()

/** Announce that the control rewrote a request routed to this model. */
export function signalRequestRewritten(model: string): void {
  rewritten.add(model)
}

/** Whether a rewritten request for this model has been proposed. */
export function requestRewritten(model: string): boolean {
  return rewritten.has(model)
}
