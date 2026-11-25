/**
 * Test-only handshake between the hanging mock adapter and the driver.
 *
 * The mock adapter emits this from inside the hanging capability lookup, after
 * the never-settling promise exists and while the Decision deadline timer is
 * already running. The driver cancels the headless lifecycle on the next
 * event-loop turn, so the regression test proves cancellation happens after
 * the query starts instead of racing a fixed startup delay.
 *
 * Both sides run in the same child process and import this module by the same
 * resolved URL, so the module-level emitter is the one shared channel.
 */

import { EventEmitter } from 'node:events'

/** Events carried on the test channel. */
type HangSignalEvents = {
  hangStarted: [model: string]
}

const bus = new EventEmitter<HangSignalEvents>()

/** Announce that the mock adapter is about to return a never-settling lookup. */
export function signalHangStarted(model: string): void {
  bus.emit('hangStarted', model)
}

/** Run the listener as soon as the mock adapter enters its hanging branch. */
export function onHangStarted(listener: (model: string) => void): void {
  bus.on('hangStarted', listener)
}
