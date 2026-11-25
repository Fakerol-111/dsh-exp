/**
 * Test-only native Decision endpoint: one local HTTP server that records every
 * request and replies from a scripted handler.
 */

import { createServer } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** One recorded native request. */
export interface RecordedDecisionRequest {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: Record<string, unknown>
}

/** One scripted native reply. */
export interface DecisionReply {
  readonly status: number
  readonly body: unknown
  /** Optional raw body, used to exercise a non-JSON response. */
  readonly raw?: string
  /** Optional delay before the reply, used to exercise the client deadline. */
  readonly delayMs?: number
  /** Optional partial body written before the response is left open. */
  readonly hangBody?: string
}

/** One captured stage 0 fixture. */
export interface CapturedFixture {
  readonly httpStatus: number
  readonly response: unknown
}

/** Read one captured fixture by file name. */
export async function readFixture(name: string): Promise<CapturedFixture> {
  const path = fileURLToPath(new URL(`./${name}`, import.meta.url))
  return JSON.parse(await readFile(path, 'utf8')) as CapturedFixture
}

/** Running test endpoint. */
export interface DecisionTestServer {
  readonly url: string
  readonly requests: readonly RecordedDecisionRequest[]
  close(): Promise<void>
}

/**
 * Start a local System One compatible endpoint.
 * @param handler - maps each parsed request body to one reply.
 * @returns the endpoint URL, recorded requests, and a close function.
 */
export async function startDecisionServer(
  handler: (body: Record<string, unknown>) => DecisionReply | Promise<DecisionReply>,
): Promise<DecisionTestServer> {
  const requests: RecordedDecisionRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        requests.push({
          path: request.url ?? '',
          headers: request.headers,
          body,
        })
        const reply = await handler(body)
        if (reply.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, reply.delayMs))
        if (response.destroyed) return
        response.writeHead(reply.status, { 'content-type': 'application/json' })
        if (reply.hangBody !== undefined) {
          // Send a response head and part of the body, then keep the body open.
          response.write(reply.hangBody)
          return
        }
        response.end(reply.raw ?? JSON.stringify(reply.body))
      })().catch(() => {
        if (!response.destroyed) response.destroy()
      })
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(address.port)}/compatible-mode/v1/systemone`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections()
      server.close((error) => { if (error === undefined) resolve(); else reject(error) })
    }),
  }
}
