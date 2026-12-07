/** Turns bounded parent observations into source-addressable context units. */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Tokenizer } from '@huggingface/tokenizers'
import { z } from 'zod'

/** Stored source text before any chunker-specific transformation. */
export const trajectoryRecordSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assistant'), seq: z.number().int().nonnegative(), text: z.string() }),
  z.object({
    kind: z.literal('tool_result'),
    seq: z.number().int().nonnegative(),
    callSeq: z.number().int().nonnegative(),
    tool: z.string(),
    paths: z.array(z.string()).readonly(),
    outcome: z.enum(['success', 'test_failed']),
    text: z.string(),
  }),
])

/** One observation from a settled parent event. */
export type TrajectoryRecord = z.infer<typeof trajectoryRecordSchema>

type ContextSource = Omit<Extract<TrajectoryRecord, { kind: 'assistant' }>, 'text'>
  | Omit<Extract<TrajectoryRecord, { kind: 'tool_result' }>, 'text'>

/** One selectable block and its position in the parent trajectory. */
export interface ContextUnit {
  readonly id: string
  readonly seq: number
  readonly part: number
  readonly source: ContextSource & { readonly lineRange?: readonly [number, number] }
  readonly text: string
}

/** Local tokenizer files with their resolved encoding and stable identity. */
export interface ContextTokenizer {
  readonly engine: Tokenizer
  readonly fingerprint: string
}

const tokenizerDocument = z.record(z.string(), z.unknown())

/**
 * Load a pinned local tokenizer for fixed-token chunking or evidence budgets.
 * @param path - path to the model's tokenizer.json.
 * @param configPath - path to its tokenizer_config.json.
 * @returns a tokenizer and hash of both exact input documents.
 */
export function loadContextTokenizer(path: string, configPath: string): ContextTokenizer {
  const tokenizer = readFileSync(path, 'utf8')
  const config = readFileSync(configPath, 'utf8')
  return {
    engine: new Tokenizer(tokenizerDocument.parse(JSON.parse(tokenizer)), tokenizerDocument.parse(JSON.parse(config))),
    fingerprint: createHash('sha256').update(tokenizer).update('\0').update(config).digest('hex'),
  }
}

/** How to cut each admitted source record. */
export type ContextChunker =
  | { readonly strategy: 'message' | 'tool_call' | 'code_block'; readonly includeAssistant: boolean }
  | {
    readonly strategy: 'fixed_tokens'
    readonly includeAssistant: boolean
    readonly tokensPerUnit: number
    readonly tokenizer: ContextTokenizer
  }

/** Chunking output including sources the tokenizer could not represent losslessly. */
export interface ChunkedContext {
  readonly units: readonly ContextUnit[]
  readonly omitted: readonly { readonly seq: number; readonly reason: 'tokenizer_cannot_split_losslessly' }[]
}

interface Piece {
  readonly text: string
  readonly lineRange?: readonly [number, number]
}

function lineRange(text: string): readonly [number, number] | undefined {
  const numbers = [...text.matchAll(/^(\d+): /gmu)].flatMap(match => match[1] === undefined ? [] : [Number(match[1])])
  const first = numbers[0]
  const last = numbers.at(-1)
  return first === undefined || last === undefined ? undefined : [first, last]
}

function readPieces(record: TrajectoryRecord): readonly Piece[] | undefined {
  if (record.kind !== 'tool_result' || record.tool !== 'read') return undefined
  const body = /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/u.exec(record.text)?.[1]
  if (body === undefined) return undefined
  const footer = /\n\n\((?:End of file|Showing lines|Output capped\.)[^\n]*\)$/u.exec(body)
  const text = footer === null ? body : body.slice(0, footer.index)
  const range = lineRange(text)
  return [
    { text, ...range === undefined ? {} : { lineRange: range } },
    ...footer === null ? [] : [{ text: footer[0].trim() }],
  ]
}

function explicitCodePieces(record: TrajectoryRecord): readonly Piece[] {
  const pieces: Piece[] = []
  let offset = 0
  for (const match of record.text.matchAll(/^```[^\n]*\n([\s\S]*?)^```[ \t]*(?=\n|$)/gmu)) {
    const before = record.text.slice(offset, match.index).trim()
    if (before !== '') pieces.push({ text: before })
    const body = match[1]?.trimEnd() ?? ''
    if (body !== '') pieces.push({ text: body })
    offset = match.index + match[0].length
  }
  const trailing = record.text.slice(offset).trim()
  if (trailing !== '') pieces.push({ text: trailing })
  return pieces
}

/**
 * Count text with the configured tokenizer, without chat framing.
 * @param tokenizer - local model vocabulary and normalization.
 * @param text - literal text to encode.
 * @returns the number of text tokens.
 */
export function encodedLength(tokenizer: ContextTokenizer, text: string): number {
  return tokenizer.engine.encode(text, { add_special_tokens: false }).ids.length
}

function tokenPieces(text: string, tokenizer: ContextTokenizer, maxTokens: number): readonly Piece[] | undefined {
  const engine = tokenizer.engine
  const ids = engine.encode(text, { add_special_tokens: false }).ids
  const pieces: Piece[] = []
  let offset = 0
  let start = 0
  while (start < ids.length) {
    let end = Math.min(ids.length, start + maxTokens)
    let piece: string | undefined
    // Token boundaries can occur inside a UTF-8 character. Require the decoded
    // slice to match the source and to fit when encoded on its own.
    for (; end > start; end -= 1) {
      const decoded = engine.decode(ids.slice(start, end), {
        skip_special_tokens: false, clean_up_tokenization_spaces: false,
      })
      if (decoded !== '' && text.startsWith(decoded, offset) && encodedLength(tokenizer, decoded) <= maxTokens) {
        piece = decoded
        break
      }
    }
    if (piece === undefined) return undefined
    pieces.push({ text: piece })
    offset += piece.length
    start = end
  }
  return offset === text.length ? pieces : undefined
}

/**
 * Cut each source independently and retain stable IDs within one dispatch.
 * @param trajectory - ordered, pre-dispatch observations.
 * @param chunker - selected strategy and its limits.
 * @returns selectable units and lossless-tokenization failures.
 */
export function chunkContext(trajectory: readonly TrajectoryRecord[], chunker: ContextChunker): ChunkedContext {
  const units: ContextUnit[] = []
  const omitted: { seq: number; reason: 'tokenizer_cannot_split_losslessly' }[] = []
  for (const record of trajectory) {
    if (record.kind === 'assistant' && !chunker.includeAssistant) continue
    const read = chunker.strategy === 'tool_call' || chunker.strategy === 'code_block' ? readPieces(record) : undefined
    const range = read?.[0]?.lineRange
    const pieces = chunker.strategy === 'fixed_tokens'
      ? tokenPieces(record.text, chunker.tokenizer, chunker.tokensPerUnit)
      : chunker.strategy === 'code_block' ? read ?? explicitCodePieces(record) : [{
        text: read?.map(piece => piece.text).join('\n\n') ?? record.text,
        ...range === undefined ? {} : { lineRange: range },
      }]
    if (pieces === undefined) {
      omitted.push({ seq: record.seq, reason: 'tokenizer_cannot_split_losslessly' })
      continue
    }
    const { text: _text, ...source } = record
    for (const [part, piece] of pieces.entries()) {
      if (piece.text.length === 0) continue
      units.push({
        id: `u${record.seq}_${part}`,
        seq: record.seq,
        part,
        source: { ...source, ...piece.lineRange === undefined ? {} : { lineRange: piece.lineRange } },
        text: piece.text,
      })
    }
  }
  return { units, omitted }
}
