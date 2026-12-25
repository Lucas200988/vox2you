import { describe, expect, it } from 'vitest'
import {
  ackReaction,
  isClosingAck,
  leavesCustomerWaiting,
  restOf,
  saysGoodbye,
  settledHint,
} from './wrap-up.js'

type Row = { id: string; direction: 'inbound' | 'outbound'; text: string }
let n = 0
const row = (direction: Row['direction'], text: string): Row => ({ id: `m${++n}`, direction, text })
const them = (text: string) => row('inbound', text)
const us = (text: string) => row('outbound', text)

describe('isClosingAck', () => {
  it('sees a message that only acknowledges, thanks or says goodbye', () => {
    for (const text of [
      'Ok',
      'ok!',
      'Okay',
      'Combinado',
      'Combina',
      'Ok, obrigada!',
      'Muito obrigada 🙏',
      'Perfeito, até segunda',
      'Até segunda-feira!',
      'Igualmente',
      'Feliz Natal pra você também 🎄',
      'Tá bom',
      'Ok, tudo bem',
      'Pode ser',
      'Sim',
      'Blz',
      'Valeu!',
      'Obrigada, boa noite',
      'Fico no aguardo',
      '👍',
      '🙏❤️',
    ])
      expect(isClosingAck(text), text).toBe(true)
  })

  it('does not take a message with content of its own for one', () => {
    for (const text of [
      '',
      'Ok, e qual o valor?',
      'Pode ser amanhã à tarde',
      'Ok 10h',
      'Ok, mas prefiro à tarde',
      'Combinado, mas posso levar meu filho?',
      'Obrigada, mas não vou poder ir',
      'Sim, quero saber o preço',
      'Não',
      'Quero remarcar',
      'Oi',
      'Boa tarde',
      'Boa tarde, tudo bem',
      'Tudo bem?',
      'Ok?',
      '😡',
      '[mensagem sem texto]',
    ])
      expect(isClosingAck(text), text).toBe(false)
  })
})

describe('ackReaction', () => {
  it('answers thanks and good wishes with a heart, and an "ok" with a thumbs-up', () => {
    expect(ackReaction('Muito obrigada!')).toBe('❤️')
    expect(ackReaction('Feliz Natal pra você também')).toBe('❤️')
    expect(ackReaction('Ok')).toBe('👍')
    expect(ackReaction('Combinado, até segunda')).toBe('👍')
  })

  it('leaves an emoji on its own without a reaction', () => {
    expect(ackReaction('👍')).toBeNull()
  })
})

describe('saysGoodbye', () => {
  it('reads a goodbye in our own message', () => {
    expect(saysGoodbye('Claro! Fico por aqui, qualquer coisa é só chamar 😊')).toBe(true)
    expect(saysGoodbye('Até segunda-feira!')).toBe(true)
    expect(saysGoodbye('Boa ceia e aproveite muito a noite 🎄')).toBe(true)
    expect(saysGoodbye('A escola fica na Avenida Exemplo, 100.')).toBe(false)
  })
})

describe('restOf', () => {
  const booked = 'Agendamento confirmado ✅ segunda 28/12 às 10:00. Te espero lá!'

  it('is at rest after a booking that asked nothing', () => {
    const now = them('Ok')
    const recent = [them('Pode ser segunda às 10h'), us(booked), now]
    expect(restOf({ recent, inboundId: now.id, hasAppointment: true })).toBe('booked')
  })

  it('tells a reply that leaves the customer waiting from one that still asks something', () => {
    expect(
      leavesCustomerWaiting('Vou confirmar esse horário com a equipe e te retorno por aqui.'),
    ).toBe(true)
    expect(
      leavesCustomerWaiting(
        'Combinado! A próxima mensagem sobre a visita é minha, com o horário de segunda.',
      ),
    ).toBe(true)
    // a question is open: the customer owes the answer, so the usual cadence applies
    expect(
      leavesCustomerWaiting(
        'Vou confirmar a condição com a equipe e já te retorno. Enquanto isso, qual é o seu objetivo?',
      ),
    ).toBe(false)
    expect(leavesCustomerWaiting('Que bom! Qual horário fica melhor pra você?')).toBe(false)
    expect(leavesCustomerWaiting('Fico por aqui, qualquer coisa é só me chamar 😊')).toBe(false)
  })

  it('does not take the confirmation block, with its map link and the unit notes, for a question', () => {
    const now = them('Ok, obrigada!')
    const confirmation = [
      '✅ Agendamento confirmado: visita',
      '📅 segunda-feira 28/12 às 10:00',
      '🗺️ Como chegar: https://www.google.com/maps/search/?api=1&query=Avenida%20Exemplo%2C%20100',
      'ℹ️ Já pensou no que quer destravar na sua comunicação? Traga suas dúvidas!',
      'Se precisar remarcar, é só me avisar por aqui.',
    ].join('\n')
    const recent = [them('Pode ser segunda às 10h'), us(`Combinado!\n\n${confirmation}`), now]
    expect(restOf({ recent, inboundId: now.id, hasAppointment: true })).toBe('booked')
    // a link on its own is not a question either
    const link = [
      them('Onde fica?'),
      us('Te espero lá! O caminho: https://www.google.com/maps/search/?api=1&query=Avenida'),
      now,
    ]
    expect(restOf({ recent: link, inboundId: now.id, hasAppointment: true })).toBe('booked')
    // what the agent wrote before the block still counts
    const asked = [them('Pode ser'), us(`Você vem de carro?\n\n${confirmation}`), now]
    expect(restOf({ recent: asked, inboundId: now.id, hasAppointment: true })).toBeNull()
  })

  it('is not at rest while a question of ours is open: the "ok" is its answer', () => {
    const now = them('Ok')
    const recent = [them('Quero conhecer'), us('Posso reservar segunda às 10:00 pra você?'), now]
    expect(restOf({ recent, inboundId: now.id, hasAppointment: false })).toBeNull()
    expect(restOf({ recent, inboundId: now.id, hasAppointment: true })).toBeNull()
    const yes = them('Sim')
    const asked = [them('Quero conhecer'), us('Me confirma se consegue chegar às 10h'), yes]
    expect(restOf({ recent: asked, inboundId: yes.id, hasAppointment: true })).toBeNull()
  })

  it('is at rest when the next step was promised by us', () => {
    const now = them('Ok')
    const recent = [
      them('Pode ser segunda de manhã'),
      us('Quando tiver o horário de segunda, te chamo aqui pra você me dizer se fica bom.'),
      now,
    ]
    expect(restOf({ recent, inboundId: now.id, hasAppointment: false })).toBe('awaiting_team')
  })

  it('reads the second half of a reply that went out after the current message', () => {
    const now = them('Ok')
    const promise = [
      them('Combina'),
      us('Combinado! A próxima mensagem sobre a visita é minha, com o horário de segunda.'),
      now,
      us('Boa ceia e aproveite muito a noite 🎄'),
    ]
    expect(restOf({ recent: promise, inboundId: now.id, hasAppointment: false })).toBe(
      'awaiting_team',
    )
    const ok = them('Ok')
    const question = [
      them('Quero conhecer'),
      us('Posso reservar segunda às 10:00 pra você?'),
      ok,
      us('A escola fica na Avenida Exemplo, 100.'),
    ]
    expect(restOf({ recent: question, inboundId: ok.id, hasAppointment: true })).toBeNull()
  })

  it('looks past an earlier "ok", but not past something the customer said and nobody answered', () => {
    const thanks = them('Obrigada')
    const twice = [them('Pode ser segunda às 10h'), us(booked), them('Ok'), thanks]
    expect(restOf({ recent: twice, inboundId: thanks.id, hasAppointment: true })).toBe('booked')
    const ok = them('Ok')
    const open = [us(booked), them('Posso levar meu filho comigo'), ok]
    expect(restOf({ recent: open, inboundId: ok.id, hasAppointment: true })).toBeNull()
  })

  it('is at rest after a goodbye, and not after any other statement', () => {
    const thanks = them('Ok, obrigado')
    const bye = [
      them('Vou pensar com calma'),
      us('Claro! Fico por aqui, qualquer coisa é só chamar 😊'),
      thanks,
    ]
    expect(restOf({ recent: bye, inboundId: thanks.id, hasAppointment: false })).toBe('goodbye')
    const ok = them('Ok')
    const plain = [them('Onde fica?'), us('A escola fica na Avenida Exemplo, 100.'), ok]
    expect(restOf({ recent: plain, inboundId: ok.id, hasAppointment: false })).toBeNull()
  })
})

describe('settledHint', () => {
  it('tells the agent to answer and let the conversation end', () => {
    const hint = settledHint('visita')
    expect(hint).toContain('a visita desta pessoa já está marcada')
    expect(hint).toContain('sem pergunta no final')
  })
})
