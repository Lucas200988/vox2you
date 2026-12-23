import { describe, expect, it } from 'vitest'
import type { Classification } from '@vox/shared'
import { renderHistory } from './memory.js'
import { justHandedBack, ownHumanRequest, wantsPerson } from './orchestrator.js'

const BRIDGE =
  'Perfeito. Vou te passar para um(a) consultor(a) da nossa equipe, que continua daqui com você em instantes.'

const msg = (
  direction: 'inbound' | 'outbound',
  text: string,
  over: { authorType?: string; handoff?: boolean } = {},
) => ({
  id: text,
  direction,
  authorType: direction === 'inbound' ? 'contact' : 'agent',
  text,
  createdAt: new Date(),
  ...over,
})

const classified = (over: Partial<Classification> = {}): Classification => ({
  intent: 'info_request',
  secondaryIntents: [],
  sentiment: 'neutral',
  urgency: 'low',
  signals: [],
  profileType: 'unknown',
  needsKnowledge: false,
  needsCatalog: false,
  needsCalendar: false,
  requestsHuman: false,
  isEmotional: false,
  mentionsProducts: [],
  confidence: 0.95,
  ...over,
})

// handed off on "1 a 1", handed back by the team, and then the customer writes "Oi"
const conversation = [
  msg('outbound', 'O que mais te desafia: falar com a equipe ou conversar 1 a 1?'),
  msg('inbound', '1 a 1'),
  msg('outbound', BRIDGE, { handoff: true }),
  msg('inbound', 'Oi'),
]

describe('a conversation handed back to the agent', () => {
  it('marks the hand-off announcement as over in the history the models read', () => {
    const lines = renderHistory(conversation, 4000, { handedBack: true }).split('\n')
    expect(lines[2]).toBe(`Agente: ${BRIDGE}`)
    expect(lines[3]).toMatch(/^\[Sistema: .*devolvida ao agente virtual/)
    expect(lines[4]).toBe('Cliente: Oi')
  })

  it('leaves the history as it was for the readers that are not the agent answering', () => {
    expect(renderHistory(conversation)).not.toContain('[Sistema:')
  })

  it("knows the customer's first turn after the hand-back", () => {
    expect(justHandedBack(conversation)).toBe(true)
    expect(
      justHandedBack([...conversation, msg('outbound', 'Oi, Lucas!'), msg('inbound', 'sim')]),
    ).toBe(false)
    expect(
      justHandedBack([
        ...conversation.slice(0, 3),
        msg('outbound', 'Oi, aqui é a consultora.', { authorType: 'user' }),
        msg('inbound', 'Oi'),
      ]),
    ).toBe(false)
    expect(justHandedBack(conversation.slice(0, 2))).toBe(false)
    expect(justHandedBack([])).toBe(false)
  })

  it('does not take a plain message for a request for a person', () => {
    const misread = classified({ intent: 'human_request', requestsHuman: true })
    expect(ownHumanRequest(misread, 'Oi')).toMatchObject({
      intent: 'unknown',
      requestsHuman: false,
    })
    expect(
      ownHumanRequest(classified({ intent: 'greeting', requestsHuman: true }), 'Oi'),
    ).toMatchObject({ intent: 'greeting', requestsHuman: false })
  })

  it('keeps the request when the customer asks for a person in the message', () => {
    const asked = classified({ intent: 'human_request', requestsHuman: true })
    expect(ownHumanRequest(asked, 'quero falar com um atendente')).toBe(asked)
    expect(ownHumanRequest(asked, 'Cadê o consultor?')).toBe(asked)
    expect(ownHumanRequest(asked, 'tem alguém aí?')).toBe(asked)
    const other = classified({ intent: 'price_request' })
    expect(ownHumanRequest(other, 'quanto custa?')).toBe(other)
  })
})

describe('a request for a person, read from the message itself', () => {
  it('is not the word "pessoa" alone', () => {
    for (const text of [
      'sou uma pessoa muito tímida',
      'é para uma pessoa só',
      'cada pessoa paga quanto?',
    ])
      expect(wantsPerson(text)).toBe(false)
  })

  it('is asking to talk to someone', () => {
    for (const text of [
      'quero falar com uma pessoa',
      'Tem atendente?',
      'prefiro falar com alguém',
      'quero ser atendido por uma pessoa',
      'me passa pra um humano',
      'alguém da equipe pode me ligar?',
    ])
      expect(wantsPerson(text)).toBe(true)
  })
})
