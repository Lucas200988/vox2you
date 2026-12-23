import { describe, expect, it } from 'vitest'
import { waitingMessages, waitingText, type WaitingMessage } from './resume.js'

let n = 0
const msg = (
  direction: 'inbound' | 'outbound',
  text: string | null,
  over: Partial<WaitingMessage> = {},
): WaitingMessage => ({
  id: `m${++n}`,
  direction,
  type: 'text',
  status: direction === 'inbound' ? 'received' : 'sent',
  text,
  transcript: null,
  ...over,
})

/** The end of a conversation as the database returns it: newest first */
const newestFirst = (...oldestFirst: WaitingMessage[]) => [...oldestFirst].reverse()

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
