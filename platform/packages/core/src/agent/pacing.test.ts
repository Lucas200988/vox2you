import { describe, expect, it } from 'vitest'
import { joinBubbles, seededUnit, splitBubbles, typingMs } from './pacing.js'

describe('typingMs', () => {
  it('grows with the text and stays between a short pause and 15 seconds', () => {
    expect(typingMs('Oi!')).toBe(2500)
    expect(typingMs('a'.repeat(100))).toBe(7000)
    expect(typingMs('a'.repeat(100))).toBeGreaterThan(typingMs('a'.repeat(40)))
    expect(typingMs('a'.repeat(900))).toBe(15000)
  })
})

describe('splitBubbles', () => {
  it('breaks where the agent left a blank line, whatever the length', () => {
    expect(
      splitBubbles('Oi, Ana! Aqui é a Gabi, da VOX 😊\n\nÉ mais pro trabalho ou pra vida pessoal?'),
    ).toEqual(['Oi, Ana! Aqui é a Gabi, da VOX 😊', 'É mais pro trabalho ou pra vida pessoal?'])
  })

  it('never sends more than two messages: later paragraphs stay in the second', () => {
    const parts = splitBubbles('Combinado!\n\n📅 quinta, 15h\n📍 Av. Brasil, 100\n\nTe espero lá.')
    expect(parts).toEqual(['Combinado!', '📅 quinta, 15h\n📍 Av. Brasil, 100\n\nTe espero lá.'])
  })

  it('keeps a short reply whole', () => {
    expect(splitBubbles('Temos sim! Qual período fica melhor pra você?')).toEqual([
      'Temos sim! Qual período fica melhor pra você?',
    ])
    expect(splitBubbles('   ')).toEqual([])
  })

  it('sends the closing question on its own', () => {
    const reply =
      'As turmas do Academy são à noite, de segunda a quinta, uma vez por semana. O método é todo prático, com exercício em toda aula. Qual dia da semana fica melhor pra você?'
    expect(splitBubbles(reply)).toEqual([
      'As turmas do Academy são à noite, de segunda a quinta, uma vez por semana. O método é todo prático, com exercício em toda aula.',
      'Qual dia da semana fica melhor pra você?',
    ])
  })

  it('breaks a reply without a question near the middle, at the end of a sentence', () => {
    const reply =
      'O Academy é o nosso curso completo de oratória, com aulas práticas uma vez por semana. Na visita você conhece a estrutura e faz uma avaliação da sua comunicação.'
    const parts = splitBubbles(reply)
    expect(parts).toHaveLength(2)
    expect(parts.join(' ')).toBe(reply)
    expect(parts[0]).toMatch(/semana\.$/)
  })

  it('does not leave a few words alone in a message', () => {
    const reply =
      'Deixa eu confirmar essa informação certinha com a equipe para não te passar nada errado. Já te retorno por aqui.'
    expect(splitBubbles(reply)).toEqual([reply])
  })

  it('does not break after an abbreviation, a numbered item or inside a sentence', () => {
    const address =
      'A VOX fica na Av. Historiador Rubens de Mendonça, bem no centro, com estacionamento na porta para quem vem de carro'
    expect(splitBubbles(address)).toEqual([address])
    const long =
      'O curso trabalha postura, voz, organização das ideias e o controle do nervosismo em apresentações, reuniões e vídeos'
    expect(splitBubbles(long)).toEqual([long])
  })

  it('keeps the invitation and its times in the same message', () => {
    const reply =
      'Que tal conhecer a escola essa semana? Tenho quinta às 15h ou sexta às 10h, qual fica melhor pra você?'
    const parts = splitBubbles(reply)
    expect(parts[parts.length - 1]).toMatch(/15h.*10h/)
  })
})

describe('joinBubbles', () => {
  const row = (over: Partial<Parameters<typeof joinBubbles>[0][number]> & { text: string }) => ({
    direction: 'outbound',
    authorType: 'agent',
    type: 'text',
    agentRunId: 'run-1' as string | null,
    ...over,
  })

  it('reads the two messages of one reply as one turn', () => {
    const out = joinBubbles([
      row({ direction: 'inbound', authorType: 'contact', agentRunId: null, text: 'Oi' }),
      row({ text: 'Oi, Ana!' }),
      row({ text: 'É mais pro trabalho ou pra vida pessoal?' }),
    ])
    expect(out.map((m) => m.text)).toEqual([
      'Oi',
      'Oi, Ana!\n\nÉ mais pro trabalho ou pra vida pessoal?',
    ])
  })

  it('leaves other runs, other authors and non-text messages apart', () => {
    const rows = [
      row({ text: 'Combinado!' }),
      row({ type: 'location', text: '📍 VOX' }),
      row({ agentRunId: 'run-2', text: 'Bom dia!' }),
      row({ authorType: 'user', agentRunId: null, text: 'Aqui é o consultor' }),
      row({ agentRunId: null, text: 'Retomada' }),
      row({ agentRunId: null, text: 'Outra retomada' }),
    ]
    expect(joinBubbles(rows)).toEqual(rows)
  })
})

describe('seededUnit', () => {
  it('is stable for a seed and spreads different seeds', () => {
    expect(seededUnit('lead-1')).toBe(seededUnit('lead-1'))
    const values = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => seededUnit(`lead-${s}`))
    for (const v of values) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
    expect(new Set(values.map((v) => v.toFixed(3))).size).toBeGreaterThan(3)
  })
})
