import { describe, expect, it } from 'vitest'
import { DEFAULT_PROMPTS } from '../prompts/defaults.js'
import { MESSAGE_HINTS_TAG, splitSystemPrompt } from './prompt-parts.js'

const TEMPLATE = [
  'Você é {{agent_name}}, da {{unit_name}}.',
  'Data/hora local: {{now}}',
  'Estágio: {{stage}}',
  '{{mode_hints}}',
  '<lead_profile>\n{{lead_profile}}\n</lead_profile>',
  '<lead_facts>\n{{facts}}\n</lead_facts>',
  '<conversation_summary>\n{{conversation_summary}}\n</conversation_summary>',
  '<knowledge>\n{{knowledge}}\n</knowledge>',
  'Responda em JSON.',
].join('\n')

const STABLE = { agent_name: 'Lia', unit_name: 'Escola Teste' }
const STABLE_HINTS = ['## MODO SDR', 'Endereço: Rua das Flores, 10']

const message = (over: Partial<Parameters<typeof splitSystemPrompt>[0]['perMessage']> = {}) => ({
  now: 'segunda-feira, 04/01/2027 10:15',
  stage: 'Novo (new)',
  lead_profile: 'Nome: Ana Exemplo',
  facts: 'objetivo: falar em público',
  conversation_summary: '(conversa recente, sem resumo)',
  knowledge: '(nenhum trecho relevante)',
  ...over,
})

const split = (
  perMessage = message(),
  messageHints = ['Intenção detectada: info_request'],
  template = TEMPLATE,
) =>
  splitSystemPrompt({
    template,
    stable: STABLE,
    perMessage,
    stableHints: STABLE_HINTS,
    messageHints,
  })

describe('splitSystemPrompt', () => {
  it('keeps the first part identical whatever the lead, the message or the time', () => {
    const a = split()
    const b = split(
      message({
        now: 'terça-feira, 05/01/2027 18:40',
        stage: 'Agendamento (scheduling)',
        lead_profile: 'Nome: Bruno Modelo',
        facts: 'profissão: engenheiro',
        conversation_summary: 'Quer vir no sábado.',
        knowledge: 'Trecho sobre a metodologia.',
      }),
      ['VISITA JÁ AGENDADA: sábado 09/01 às 09:00', 'Intenção detectada: booking_request'],
    )
    expect(a.stable).toBe(b.stable)
    expect(a.message).not.toBe(b.message)
  })

  it('leaves nothing of the message in the first part, only where to find it', () => {
    const { stable } = split()
    for (const value of Object.values(message())) expect(stable).not.toContain(value)
    expect(stable).not.toContain('Intenção detectada')
    expect(stable).toContain('Você é Lia, da Escola Teste.')
    expect(stable).toContain('## MODO SDR\nEndereço: Rua das Flores, 10')
    expect(stable).toContain('Data/hora local: (em <now>, nos dados desta mensagem, ao final)')
    expect(stable).toContain('<lead_facts>\n(em <lead_facts>, nos dados desta mensagem, ao final)')
    expect(stable).toContain(`estão em <${MESSAGE_HINTS_TAG}>, ao final`)
    expect(stable).not.toMatch(/\{\{/)
  })

  it('sends what belongs to the message after it, under the tags the first part names', () => {
    const { message: part } = split()
    expect(part).toContain('<now>\nsegunda-feira, 04/01/2027 10:15\n</now>')
    expect(part).toContain('<stage>\nNovo (new)\n</stage>')
    expect(part).toContain('<lead_profile>\nNome: Ana Exemplo\n</lead_profile>')
    expect(part).toContain('<lead_facts>\nobjetivo: falar em público\n</lead_facts>')
    expect(part).toContain('<knowledge>\n(nenhum trecho relevante)\n</knowledge>')
    expect(part).toContain(
      `<${MESSAGE_HINTS_TAG}>\nIntenção detectada: info_request\n</${MESSAGE_HINTS_TAG}>`,
    )
    // the instructions of the message come last, closest to the conversation
    expect(part.indexOf(`<${MESSAGE_HINTS_TAG}>`)).toBeGreaterThan(part.indexOf('<knowledge>'))
  })

  it('does not hand a template a value it left out', () => {
    const { stable, message: part } = split(
      message(),
      ['Intenção detectada: info_request'],
      'Você é {{agent_name}}. Agora são {{now}}.',
    )
    expect(stable).toBe('Você é Lia. Agora são (em <now>, nos dados desta mensagem, ao final).')
    expect(part).toContain('<now>')
    expect(part).not.toContain('<lead_facts>')
    expect(part).not.toContain('<knowledge>')
    expect(part).not.toContain(MESSAGE_HINTS_TAG)
  })

  it('caches the whole of the platform prompt but its six changing values', () => {
    const template = DEFAULT_PROMPTS['conversation.system'].content
    const { stable, message: part } = splitSystemPrompt({
      template,
      stable: { ...STABLE, unit_city: 'Cidade', max_chars: 240, max_questions: 1 },
      perMessage: message(),
      stableHints: STABLE_HINTS,
      messageHints: ['Intenção detectada: info_request'],
    })
    expect(stable).toContain('## Regras invioláveis')
    expect(stable).toContain('## Formato da resposta')
    expect(stable).toContain('no máximo 240 caracteres')
    expect(stable).not.toMatch(/\{\{/)
    for (const tag of [
      'now',
      'stage',
      'lead_profile',
      'lead_facts',
      'conversation_summary',
      'knowledge',
    ])
      expect(part).toContain(`<${tag}>\n`)
  })
})
