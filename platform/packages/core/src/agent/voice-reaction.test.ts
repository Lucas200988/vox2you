import { describe, expect, it } from 'vitest'
import { firstEmoji, objectionHint, sdrModeRules, toSpeechText, wordOverlap } from './orchestrator.js'

describe('voice reply helpers', () => {
  it('turns a WhatsApp reply into text to be spoken', () => {
    expect(toSpeechText('*Que demais*, Felipe! 😍🎉\n\nConsigo _amanhã_ às 9h 👍🏽')).toBe(
      'Que demais, Felipe!\nConsigo amanhã às 9h',
    )
    expect(toSpeechText('😊')).toBe('')
  })

  it('measures how much of the text the voice model actually said', () => {
    const text = 'Oi, Felipe! Consigo te receber amanhã às nove ou às onze.'
    expect(wordOverlap(text, 'Oi Felipe, consigo te receber amanha as nove ou as onze')).toBe(1)
    // the model answered instead of reading
    expect(wordOverlap(text, 'Claro! Como posso te ajudar hoje?')).toBeLessThan(0.3)
    expect(wordOverlap('', 'qualquer coisa')).toBe(1)
  })
})

describe('reactions', () => {
  it('keeps only the first emoji of what the model wrote', () => {
    expect(firstEmoji('👏')).toBe('👏')
    expect(firstEmoji('reagir com ❤️ aqui')).toBe('❤️')
    expect(firstEmoji('👍🏽👍')).toBe('👍🏽')
    expect(firstEmoji('nenhuma')).toBeNull()
    expect(firstEmoji('')).toBeNull()
    expect(firstEmoji(undefined)).toBeNull()
  })
})

describe('objection handling', () => {
  it('tells the agent which attempt it is on and changes the approach each time', () => {
    const first = objectionHint(1, 3)
    const second = objectionHint(2, 3)
    const last = objectionHint(3, 3)
    expect(first).toContain('tentativa 1 de 3')
    expect(second).toContain('tentativa 2 de 3')
    expect(last).toContain('tentativa 3 de 3')
    expect(last).toContain('Última tentativa')
    expect(new Set([first, second, last]).size).toBe(3)
    for (const h of [first, second, last]) expect(h).toContain('NÃO use a ação handoff')
  })

  it('keeps objections with the agent in SDR mode and carries the VOX way of serving', () => {
    const rules = sdrModeRules('visita presencial na unidade')
    expect(rules).toContain('JEITO VOX DE ATENDER')
    expect(rules).toContain('até 3 tentativas')
    expect(rules).not.toContain('insiste em preço por mensagem')
    // the one exception to "no products by message": the courses, once, when the visit is refused
    expect(rules).toContain('"VISITA NÃO ACEITA"')
    expect(rules).toContain('Não apresente as modalidades de novo')
  })
})
