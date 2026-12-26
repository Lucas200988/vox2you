import { PromptRegistry } from '../prompts/registry.js'

/**
 * The system prompt in two parts, for prompt caching.
 *
 * Most of the prompt is the same for every message of an agent: the template's own text, the rules
 * of the mode, the unit's details. That part is sent first and read from the provider's cache at a
 * fraction of the input price. What changes with the lead, the message or the clock is sent after
 * it, under the tag the first part points to. One changing value inside the first part would make
 * every message pay for all of it again, so only the values listed here may change.
 */

/** Template variables that change from one message to the next, and the tag each one is sent under */
const PER_MESSAGE_TAGS = {
  now: 'now',
  stage: 'stage',
  lead_profile: 'lead_profile',
  facts: 'lead_facts',
  conversation_summary: 'conversation_summary',
  knowledge: 'knowledge',
} as const

export type PerMessageVariable = keyof typeof PER_MESSAGE_TAGS

/** Tag of the instructions that hold for one message only: the changing part of {{mode_hints}} */
export const MESSAGE_HINTS_TAG = 'instrucoes_desta_mensagem'

const MESSAGE_PART_HEAD =
  'DADOS E INSTRUÇÕES DESTA MENSAGEM (completam as instruções acima, nos pontos que apontam para cá):'

export interface PromptParts {
  /** Identical for every message of the agent: goes in the cached prefix */
  stable: string
  /** This message only */
  message: string
}

const pointer = (tag: string) => `(em <${tag}>, nos dados desta mensagem, ao final)`

const uses = (template: string, variable: string) =>
  new RegExp(`\\{\\{\\s*${variable}\\s*\\}\\}`).test(template)

export function splitSystemPrompt(input: {
  template: string
  /** Values that are the same for every message of this agent */
  stable: Record<string, string | number | null | undefined>
  /** Values of this message */
  perMessage: Record<PerMessageVariable, string>
  /** The fixed part of {{mode_hints}}: rules of the mode, the unit's details */
  stableHints: string[]
  /** The part of {{mode_hints}} written for this message */
  messageHints: string[]
}): PromptParts {
  const { template } = input
  const variables = Object.keys(PER_MESSAGE_TAGS) as PerMessageVariable[]
  const pointers = Object.fromEntries(variables.map((v) => [v, pointer(PER_MESSAGE_TAGS[v])]))
  const stable = PromptRegistry.render(template, {
    ...input.stable,
    ...pointers,
    mode_hints: [
      ...input.stableHints,
      `As instruções específicas desta mensagem estão em <${MESSAGE_HINTS_TAG}>, ao final: siga-as junto com as regras acima.`,
    ].join('\n'),
  })
  // a template that leaves a variable out does not get its value through the back door
  const blocks = variables
    .filter((v) => uses(template, v))
    .map((v) => block(PER_MESSAGE_TAGS[v], input.perMessage[v]))
  if (uses(template, 'mode_hints'))
    blocks.push(block(MESSAGE_HINTS_TAG, input.messageHints.join('\n')))
  return { stable, message: [MESSAGE_PART_HEAD, ...blocks].join('\n') }
}

function block(tag: string, content: string): string {
  return `<${tag}>\n${content}\n</${tag}>`
}
