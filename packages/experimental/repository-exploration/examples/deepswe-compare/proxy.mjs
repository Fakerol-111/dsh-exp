/** Credential-free request capture and upstream timing for the paired experiment. */

import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const lines = createInterface({ input: process.stdin })
const configuration = JSON.parse(await new Promise(resolve => lines.once('line', resolve)))
lines.close()
const { output, casdaoBaseUrl, casdaoKey, jevEndpoint, jevKey } = configuration
mkdirSync(output, { recursive: true, mode: 0o700 })
let sequence = 0
const active = new Set()

const server = createServer(async (request, response) => {
  const match = /^\/([a-zA-Z0-9_-]+)\/(v1\/chat\/completions|decisions)$/.exec(request.url ?? '')
  if (request.method !== 'POST' || !match) { response.writeHead(404).end(); return }
  const run = match[1]
  const kind = match[2] === 'decisions' ? 'jev' : 'main'
  const access = configuration.runs[run]
  if (!access || request.headers.authorization !== `Bearer ${access.token}` || (kind === 'jev' && !access.jevEnabled)) {
    response.writeHead(403).end(); return
  }
  const directory = join(output, run)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const id = String(++sequence).padStart(5, '0')
  const started = performance.now()
  const record = { id, run, kind, startedAtEpochMs: Date.now(), requestBytes: 0, responseBytes: 0,
    httpStatus: null, headersMs: null, firstEventMs: null, firstTokenMs: null, firstContentMs: null,
    firstReasoningMs: null, firstToolArgumentsMs: null, elapsedMs: null, usage: null,
    actualModels: [], done: false, error: null, requestFile: `${id}.request.json`, rawFile: `${id}.response.raw` }
  const controller = new AbortController()
  active.add(controller)
  const cancel = () => { if (!response.writableEnded) controller.abort(new Error('Client disconnected')) }
  response.once('close', cancel)
  try {
    const chunks = []
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk))
      record.requestBytes += chunk.length
      if (record.requestBytes > 16000000) throw new Error('Experiment request exceeds 16 MB')
    }
    const bytes = Buffer.concat(chunks)
    const body = JSON.parse(bytes.toString())
    if (kind === 'main') {
      record.receivedRequestFile = `${id}.received.request.json`
      writeFileSync(join(directory, record.receivedRequestFile), JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })
      record.removedOutputCaps = {}
      for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
        if (Object.hasOwn(body, field)) record.removedOutputCaps[field] = body[field]
        delete body[field]
      }
    }
    const forwarded = Buffer.from(JSON.stringify(body))
    record.forwardedRequestBytes = forwarded.length
    if (kind === 'main' && body.model !== 'deepseek-v4-flash') throw new Error('Only DeepSeek Flash is authorized in this experiment')
    if (kind === 'jev' && body.model !== 'aiXdecision-261115') throw new Error('Unexpected Jev model')
    record.requestedModel = body.model
    writeFileSync(join(directory, record.requestFile), JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })
    writeFileSync(join(directory, record.rawFile), '', { mode: 0o600 })
    const upstream = await fetch(kind === 'main' ? casdaoBaseUrl.replace(/\/$/, '') + '/chat/completions' : jevEndpoint,
      { method: 'POST', headers: { authorization: `Bearer ${kind === 'main' ? casdaoKey : jevKey}`, 'content-type': 'application/json' },
        body: forwarded, signal: controller.signal })
    record.headersMs = performance.now() - started
    record.httpStatus = upstream.status
    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-cache' })
    let pending = ''
    let rawText = ''
    const decoder = new TextDecoder()
    const mark = (key, present) => {
      if (!present || record[key] !== null) return
      record[key] = performance.now() - started
      if (key === 'firstTokenMs') process.stdout.write(JSON.stringify({ type: 'first_token', run, id, firstTokenMs: record.firstTokenMs }) + '\n')
    }
    const consume = line => {
      if (!line.startsWith('data:')) return
      mark('firstEventMs', true)
      const data = line.slice(5).trim()
      if (data === '[DONE]') { record.done = true; return }
      let event
      try { event = JSON.parse(data) }
      catch (_invalidEvent) { return }
      if (event.model && !record.actualModels.includes(event.model)) record.actualModels.push(event.model)
      if (event.usage) record.usage = event.usage
      for (const choice of event.choices ?? []) {
        const delta = choice.delta ?? {}
        const content = typeof delta.content === 'string' && delta.content.length > 0
        const reasoning = typeof (delta.reasoning_content ?? delta.reasoning) === 'string' && (delta.reasoning_content ?? delta.reasoning).length > 0
        const argumentsPresent = (delta.tool_calls ?? []).some(call => typeof call.function?.arguments === 'string' && call.function.arguments.length > 0)
        const namePresent = (delta.tool_calls ?? []).some(call => typeof call.function?.name === 'string' && call.function.name.length > 0)
        mark('firstContentMs', content)
        mark('firstReasoningMs', reasoning)
        mark('firstToolArgumentsMs', argumentsPresent)
        mark('firstTokenMs', content || reasoning || argumentsPresent || namePresent)
      }
    }
    if (!upstream.body) throw new Error('Upstream response has no body')
    for await (const chunk of upstream.body) {
      const decoded = decoder.decode(chunk, { stream: true })
      record.responseBytes += chunk.length
      appendFileSync(join(directory, record.rawFile), chunk)
      if (response.destroyed) throw new Error('Client disconnected')
      response.write(chunk)
      if (kind === 'main' && body.stream) {
        pending += decoded
        let newline
        while ((newline = pending.indexOf('\n')) !== -1) { consume(pending.slice(0, newline).trimEnd()); pending = pending.slice(newline + 1) }
      } else rawText += decoded
    }
    if (kind === 'main' && body.stream) {
      if (pending.trim()) consume(pending.trimEnd())
    } else {
      const event = JSON.parse(rawText + decoder.decode())
      record.usage = event.usage ?? null
      if (event.model) record.actualModels.push(event.model)
      record.done = upstream.ok
    }
    response.end()
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error)
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: record.error } }))
    else response.destroy()
  } finally {
    response.off('close', cancel)
    active.delete(controller)
    record.elapsedMs = performance.now() - started
    writeFileSync(join(directory, `${id}.metrics.json`), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    appendFileSync(join(directory, 'requests.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 })
  }
})

server.listen(0, configuration.bindHost, () => {
  const address = server.address()
  process.stdout.write(JSON.stringify({ port: address.port }) + '\n')
})
process.on('SIGTERM', () => {
  for (const controller of active) controller.abort(new Error('Experiment proxy stopping'))
  server.closeAllConnections()
  server.close(() => process.exit(0))
})
