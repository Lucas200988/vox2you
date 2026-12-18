import { describe, expect, it } from 'vitest'
import { answersAgentQuestion } from './orchestrator.js'

const msg = (
  direction: 'inbound' | 'outbound',
  text: string,
  authorType = direction === 'inbound' ? 'contact' : 'agent',
) => ({
  id: text,
  direction,
  authorType,
  text,
  createdAt: new Date(),
})

describe('answersAgentQuestion', () => {
  it('recognizes a short answer to the agent question', () => {
    expect(
      answersAgentQuestion([
        msg('inbound', 'oi'),
        msg('outbound', 'É mais pra perder o nervosismo ou pra apresentações no trabalho?'),
        msg('inbound', 'para as duas coisas'),
      ]),
    ).toBe(true)
  })

  it('is false without a question, after a human consultant, or for a long new message', () => {
    expect(
      answersAgentQuestion([msg('outbound', 'Tudo certo, até lá.'), msg('inbound', 'ok')]),
    ).toBe(false)
    expect(
      answersAgentQuestion([msg('outbound', 'Pode vir amanhã?', 'user'), msg('inbound', 'posso')]),
    ).toBe(false)
    expect(
      answersAgentQuestion([
        msg('outbound', 'Qual período fica melhor?'),
        msg(
          'inbound',
          'na verdade eu queria saber outra coisa antes de tudo, se vocês têm turma para empresas grandes',
        ),
      ]),
    ).toBe(false)
    expect(answersAgentQuestion([msg('inbound', 'oi')])).toBe(false)
  })
})
