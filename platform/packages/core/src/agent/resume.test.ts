import { describe, expect, it } from 'vitest'
import { waitingMessages, waitingText, type WaitingMessage } from './resume.js'

let n = 0
const START = Date.UTC(2026, 0, 5, 13, 0, 0)
/** A message written one minute after the one before it, unless `at` (seconds from the start) says when */
const msg = (
  direction: 'inbound' | 'outbound',
  text: string | null,
  over: Partial<WaitingMessage> & { at?: number } = {},
): WaitingMessage => {
  const { at, ...rest } = over
  n++
  return {
    id: `m${String(n).padStart(4, '0')}`,
    direction,
    type: 'text',
    authorType: direction === 'inbound' ? 'contact' : 'agent',
    status: direction === 'inbound' ? 'received' : 'sent',
    text,
    transcript: null,
    createdAt: new Date(START + (at ?? n * 60) * 1000),
    ...rest,
  }
}

/** The end of a conversation as the database returns it: newest first */
const newestFirst = (...oldestFirst: WaitingMessage[]) =>
  [...oldestFirst].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

describe('waitingMessages', () => {
  it('returns what the customer wrote after the last message sent to them, oldest first', () => {
    const tail = newestFirst(
      msg('inbound', 'quanto custa?'),
      msg('outbound', 'esse valor faz sentido para você?'),
      msg('inbound', 'esse valor é de qual curso?'),
      msg('inbound', 'e dos demais?'),
    )
    expect(waitingMessages(tail).map((m) => m.text)).toEqual([
      'esse valor é de qual curso?',
      'e dos demais?',
    ])
  })

  it('is empty when the last word was ours, or the conversation is empty', () => {
    expect(waitingMessages(newestFirst(msg('inbound', 'oi'), msg('outbound', 'olá!')))).toEqual([])
    expect(waitingMessages([])).toEqual([])
  })

  it('ignores a reaction: it asks for no answer', () => {
    const tail = newestFirst(
      msg('outbound', 'combinado!'),
      msg('inbound', '👍', { type: 'reaction' }),
    )
    expect(waitingMessages(tail)).toEqual([])
  })

  it('looks past a message that failed to reach the customer', () => {
    const tail = newestFirst(
      msg('outbound', 'olá!'),
      msg('inbound', 'vocês têm turma à noite?'),
      msg('outbound', 'temos sim', { status: 'failed' }),
    )
    expect(waitingMessages(tail).map((m) => m.text)).toEqual(['vocês têm turma à noite?'])
  })
})

describe('waitingMessages, when the clocks say little', () => {
  // the provider stamps a customer message in whole seconds; ours carry the server's milliseconds
  it('keeps waiting what the customer wrote in the same moment as a message from a person', () => {
    const tail = newestFirst(
      msg('inbound', 'vocês têm turma à noite?', { at: 10 }),
      msg('outbound', 'bom dia!', { at: 10.6, authorType: 'user' }),
    )
    expect(waitingMessages(tail).map((m) => m.text)).toEqual(['vocês têm turma à noite?'])
  })

  it('does not go further back than that moment', () => {
    const tail = newestFirst(
      msg('inbound', 'vocês têm turma à noite?', { at: 10 }),
      msg('outbound', 'temos sim, às 19h', { at: 40, authorType: 'user' }),
    )
    expect(waitingMessages(tail)).toEqual([])
  })

  it("takes the agent's reply as the answer to all that was there when it wrote", () => {
    const tail = newestFirst(
      msg('inbound', 'quanto custa?', { at: 10 }),
      msg('outbound', 'posso te explicar como funciona?', { at: 10.4 }),
    )
    expect(waitingMessages(tail)).toEqual([])
  })

  it('gives two messages of the same second in the same order every time', () => {
    const a = msg('inbound', 'oi', { at: 10 })
    const b = msg('inbound', 'tudo bem?', { at: 10 })
    expect(waitingMessages([a, b])).toEqual(waitingMessages([b, a]))
    expect(waitingMessages([b, a])).toHaveLength(2)
  })
})

describe('waitingText', () => {
  it('reads a text as it is', () => {
    expect(waitingText(msg('inbound', '  e dos demais?  '))).toBe('e dos demais?')
  })

  it('reads an audio by what was said in it', () => {
    expect(
      waitingText(msg('inbound', null, { type: 'audio', transcript: 'quero saber dos horários' })),
    ).toBe('quero saber dos horários')
  })

  it('reads a photo by its caption and what was seen in it', () => {
    expect(
      waitingText(
        msg('inbound', 'é esse o curso?', { type: 'image', transcript: 'print de um anúncio' }),
      ),
    ).toBe('é esse o curso?\n[cliente enviou uma foto: print de um anúncio]')
    expect(waitingText(msg('inbound', null, { type: 'image' }))).toBe('[cliente enviou uma imagem]')
  })

  it('names what has no text', () => {
    expect(waitingText(msg('inbound', null, { type: 'document' }))).toBe(
      '[cliente enviou um documento]',
    )
    expect(waitingText(msg('inbound', null, { type: 'location' }))).toBe(
      '[cliente enviou uma localização]',
    )
    expect(waitingText(msg('inbound', null, { type: 'audio' }))).toBe('[mensagem sem texto]')
  })
})
