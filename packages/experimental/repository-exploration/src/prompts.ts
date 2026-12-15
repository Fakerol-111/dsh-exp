/** Validated editable Jev templates loaded independently of the routing plugin. */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Question } from './types.ts'

const templateSchema = z.object({ type: z.literal('choice'), name: z.string(), instructions: z.string().min(1),
  choices: z.array(z.object({ value: z.string().min(1), description: z.string().min(1) })).min(2) })

/** A human-editable Choice with explicit option descriptions. */
export type Template = z.infer<typeof templateSchema>

/** The four independent decision stages used by the repository explorer. */
export interface Prompts {
  directory: Template
  file: Template
  relation: Template
  handoff: Template
}

/**
 * Load editable templates and require the action values each stage executes.
 * @param directory - absolute prompt directory.
 * @returns validated templates.
 */
export async function loadPrompts(directory: string): Promise<Prompts> {
  const load = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(directory, name), 'utf8'))
  const result = { directory: templateSchema.parse(await load('01.directory.json')),
    file: templateSchema.parse(await load('02.file-reading.json')),
    relation: templateSchema.parse(await load('03.follow-relation.json')),
    handoff: templateSchema.parse(await load('04.handoff.json')) }
  for (const [template, values] of [[result.directory, ['yes', 'no']], [result.file, ['yes', 'no']],
    [result.relation, ['yes', 'no']], [result.handoff, ['modify', 'context', 'test', 'defer']]] as const) {
    if (template.choices.length !== values.length || new Set(template.choices.map(choice => choice.value)).size !== values.length
      || template.choices.some(choice => !values.some(value => value === choice.value))) throw new Error('Prompt action values do not match this stage')
  }
  return result
}

/**
 * Substitute actual object fields into one Choice.
 * @param template - editable template.
 * @param fields - current object's fields and batch index.
 * @param name - host-owned unique question name for this batch.
 * @returns an independently evaluated native question.
 */
export function renderQuestion(template: Template, fields: Record<string, unknown>, name: string): Question {
  const replace = (text: string): string => text.replace(/\{([A-Za-z_]+)\}/g, (_match, key: string) => {
    const value = fields[key]
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`Missing prompt field ${key}`)
    return String(value)
  })
  return { type: 'choice', name, instructions: replace(template.instructions),
    choices: template.choices.map(choice => ({ value: choice.value, description: replace(choice.description) })) }
}
