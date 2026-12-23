import { describe, expect, it } from 'vitest'
import { answersAgentQuestion, groundedConfidence } from './orchestrator.js'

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

describe('groundedConfidence', () => {
  const base = {
    confidence: 0.85,
    needsKnowledge: true,
    knowledgeHits: 0,
    answeringAgentQuestion: false,
  }

  it('caps an informational answer that found nothing in the knowledge base', () => {
    expect(groundedConfidence(base)).toBe(0.5)
    expect(groundedConfidence({ ...base, confidence: 0.3 })).toBe(0.3)
  })

  it('leaves the confidence alone when knowledge was found or none was needed', () => {
    expect(groundedConfidence({ ...base, knowledgeHits: 2 })).toBe(0.85)
    expect(groundedConfidence({ ...base, needsKnowledge: false })).toBe(0.85)
  })

  it('does not cap a short answer to the question the agent just asked', () => {
    // "1 a 1" after "falar com a equipe, apresentar projetos ou conversar 1 a 1?"
    expect(groundedConfidence({ ...base, answeringAgentQuestion: true })).toBe(0.85)
  })
})
