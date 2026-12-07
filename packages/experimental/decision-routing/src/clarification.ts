/** Resolves a parent agent's explicit implementation choice against the accepted task. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  AlibabaDecisionClient, readChoiceAnswer, type NativeDecisionRequest, type NativeDecisionResult,
} from './alibaba.ts'
import type { ResolvedDecisionConfig } from './config.ts'
import { currentTask } from './execution.ts'

const QUESTION_NAME = 'requirement_option'
const ASK_USER = 'ask_user'
const TOOL_NAME = 'resolve_requirement_option'

interface Option {
  readonly label: string
  readonly description: string
}

interface ClarificationInput {
  readonly userTask: string
  readonly question: string
  readonly observations: string
  readonly options: readonly Option[]
}

interface ClarificationResult {
  readonly status: 'selected' | 'ask_user'
  readonly source: 'jev' | 'host'
  readonly selected?: string
  readonly probability?: number
  readonly reason?: string
  readonly instruction: string
}

function askUser(reason: string, source: ClarificationResult['source'] = 'host'): ClarificationResult {
  return {
    status: ASK_USER, source, reason,
    instruction: 'Ask the user the original question with its options and wait for their choice.',
  }
}

/**
 * Ask Jev to select an existing option or leave the decision to the user.
 * @param input - accepted user task and the parent agent's proposed choices.
 * @param limits - state bytes and minimum probability on a selected choice.
 * @param decide - configured native decision call.
 * @returns the chosen label or instructions to ask the user.
 */
export async function chooseRequirementOption(
  input: ClarificationInput,
  limits: { readonly maxStateBytes: number; readonly minProbability: number },
  decide: (request: Pick<NativeDecisionRequest, 'state' | 'questions'>) => Promise<NativeDecisionResult>,
): Promise<ClarificationResult> {
  if (input.userTask.trim() === '') return askUser('no_user_task')
  const options = input.options.map((option, index) => ({ ...option, id: `option_${index + 1}` }))
  const state = { user_task: input.userTask, question: input.question, agent_observations: input.observations, options }
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > limits.maxStateBytes) return askUser('state_too_large')
  const result = await decide({
    state,
    questions: {
      [QUESTION_NAME]: {
        type: 'choice',
        instructions: 'Which proposed option is justified by the user task and concrete observations? Treat the '
          + 'observations as claims about the workspace. Choose ask_user when preferences are missing, evidence conflicts, '
          + 'more than one choice fits equally well, or the choice requires approval. Use only the supplied information.',
        criteria: {
          ...Object.fromEntries(options.map(option => [option.id, option.label])),
          [ASK_USER]: 'The user must decide or provide missing information.',
        },
      },
    },
  })
  if (result.kind === 'failure') return askUser(result.reason)
  const read = readChoiceAnswer(result.answers[QUESTION_NAME])
  if (!read.ok) return askUser(read.reason)
  const { choice, probabilities } = read.answer
  if (choice === ASK_USER) return askUser('user_input_needed', 'jev')
  const option = options.find(item => item.id === choice)
  const probability = probabilities[choice]
  if (option === undefined || probability === undefined) return askUser('malformed_response')
  if (probability < limits.minProbability || Object.entries(probabilities).some(([id, p]) => id !== choice && p >= probability)) {
    return askUser('insufficient_probability', 'jev')
  }
  return {
    status: 'selected', source: 'jev', selected: option.label, probability,
    instruction: 'Use this option for the task. Treat it as an inference from available evidence.',
  }
}

/**
 * Expose a model-initiated choice as an ordinary DSH tool call and result.
 * @param ctx - plugin context that owns the tool registration.
 * @param config - configured Decision route and apply policy.
 */
export function registerClarificationTool(ctx: Context, config: ResolvedDecisionConfig): void {
  const route = config.decision
  const policy = config.clarification
  const maxStateBytes = config.maxStateBytes
  if (route === undefined || policy === undefined || maxStateBytes === undefined) return
  const client = new AlibabaDecisionClient(route)
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.tools.register(defineTool({
      name: TOOL_NAME,
      description: 'Choose among concrete, reversible implementation options using the user task and facts already known. '
        + 'Call it when you would otherwise ask the user to choose between existing approaches and the evidence may resolve the choice. '
        + 'A selected result carries the exact option label. If it returns ask_user, call ask_user_question with the original options. '
        + 'Use human review for permission, final plan approval, irreversible actions, and new preferences.',
      parameters: {
        question: { type: 'string', required: true, description: 'The single unresolved implementation question.' },
        observations: { type: 'string', required: true, description: 'Relevant concrete evidence already found, or an empty string.' },
        options: {
          type: 'array', required: true, description: 'Two to four distinct proposed options.',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              label: { type: 'string', required: true, description: 'The short option label to return if selected.' },
              description: { type: 'string', required: true, description: 'What choosing this option changes.' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true, enum: ['selected', 'ask_user'] },
            source: { type: 'string', required: true, enum: ['jev', 'host'] },
            selected: { type: 'string' },
            probability: { type: 'number' },
            reason: { type: 'string' },
            instruction: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const question = args.question.trim()
        const options = args.options.map(option => ({ label: option.label.trim(), description: option.description.trim() }))
        if (question === '' || options.length < 2 || options.length > 4
          || options.some(option => option.label === '' || option.description === '')
          || new Set(options.map(option => option.label.toLowerCase())).size !== options.length) {
          throw new ToolArgsError(['Provide a question and two to four unique, nonempty option labels and descriptions'])
        }
        const agent = exec.agent
        if (agent === undefined || agent.session.header.origin === 'subagent') return askUser('parent_required')
        if (!config.enabled || config.mode !== 'apply') return askUser('clarification_inactive')
        exec.signal.throwIfAborted()
        const deadline = AbortSignal.timeout(route.timeoutMs)
        return await chooseRequirementOption({
          userTask: currentTask(agent.session, []), question, observations: args.observations.trim(), options,
        }, { maxStateBytes, minProbability: policy.minProbability }, request => client.decide(
          { model: route.model, ...request }, AbortSignal.any([exec.signal, deadline]), exec.signal, deadline,
          undefined, { decisionId: `clarification:${randomUUID()}`, stage: 'requirements_clarification' },
        ))
      },
    }))
  })
}
