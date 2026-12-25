import { describe, expect, it } from 'vitest'
import { TurnBuffer, type Turn, type TurnPart } from './turns.js'

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const part = (messageId: string, text: string, heldFollowUpIds: string[] = []): TurnPart => ({
  messageId,
  text: Promise.resolve(text),
  heldFollowUpIds,
})

function recorder() {
  const turns: Turn[] = []
  const answer = async (turn: Turn) => {
    turns.push(turn)
    return turn.text
  }
  return { turns, answer }
}

describe('TurnBuffer', () => {
  it('answers a single message as it is', async () => {
    const { turns, answer } = recorder()
    const buffer = new TurnBuffer()
    expect(await buffer.take('c1', part('m1', 'Oi, tudo bem?', ['f1']), 10, answer)).toBe(
      'Oi, tudo bem?',
    )
    expect(turns).toEqual([{ text: 'Oi, tudo bem?', messageIds: ['m1'], heldFollowUpIds: ['f1'] }])
  })

  it('lets the last of several messages in a row answer for all of them', async () => {
    const { turns, answer } = recorder()
    const buffer = new TurnBuffer()
    const first = buffer.take('c1', part('m1', 'Oi', ['f1']), 60, answer)
    await tick(15)
    const second = buffer.take('c1', part('m2', 'tudo bem?'), 60, answer)
    await tick(15)
    const third = buffer.take('c1', part('m3', 'queria saber do curso', ['f1', 'f2']), 60, answer)

    expect(await Promise.all([first, second, third])).toEqual([
      null,
      null,
      'Oi\ntudo bem?\nqueria saber do curso',
    ])
    expect(turns).toEqual([
      {
        text: 'Oi\ntudo bem?\nqueria saber do curso',
        messageIds: ['m1', 'm2', 'm3'],
        heldFollowUpIds: ['f1', 'f2'],
      },
    ])
  })

  it('starts a new turn for a message that comes after the pause', async () => {
    const { turns, answer } = recorder()
    const buffer = new TurnBuffer()
    expect(await buffer.take('c1', part('m1', 'Qual o endereço?'), 20, answer)).toBe(
      'Qual o endereço?',
    )
    expect(await buffer.take('c1', part('m2', 'E tem estacionamento?'), 20, answer)).toBe(
      'E tem estacionamento?',
    )
    expect(turns.map((t) => t.messageIds)).toEqual([['m1'], ['m2']])
  })

  it('keeps conversations apart', async () => {
    const { turns, answer } = recorder()
    const buffer = new TurnBuffer()
    const one = buffer.take('c1', part('m1', 'Bom dia'), 30, answer)
    const other = buffer.take('c2', part('m2', 'Boa tarde'), 30, answer)
    expect(await Promise.all([one, other])).toEqual(['Bom dia', 'Boa tarde'])
    expect(turns).toHaveLength(2)
  })

  it('waits for an earlier audio that is still being transcribed', async () => {
    const { turns, answer } = recorder()
    const buffer = new TurnBuffer()
    let transcribed!: (text: string) => void
    const audio = new Promise<string>((resolve) => (transcribed = resolve))
    const first = buffer.take(
      'c1',
      { messageId: 'm1', text: audio, heldFollowUpIds: [] },
      30,
      answer,
    )
    const second = buffer.take('c1', part('m2', 'consegue me responder?'), 30, answer)

    await tick(80)
    expect(turns).toHaveLength(0)
    transcribed('quero marcar uma visita')
    expect(await second).toBe('quero marcar uma visita\nconsegue me responder?')
    expect(await first).toBeNull()
  })

  it('answers what arrived during an answer once that answer has gone out', async () => {
    const buffer = new TurnBuffer()
    const order: string[] = []
    let release!: () => void
    const typing = new Promise<void>((resolve) => (release = resolve))
    const slow = async (turn: Turn) => {
      order.push(`start ${turn.text}`)
      await typing
      order.push(`end ${turn.text}`)
      return turn.text
    }
    const quick = async (turn: Turn) => {
      order.push(`start ${turn.text}`)
      return turn.text
    }

    const first = buffer.take('c1', part('m1', 'primeira'), 20, slow)
    await tick(50)
    const second = buffer.take('c1', part('m2', 'segunda'), 20, quick)
    const third = buffer.take('c1', part('m3', 'terceira'), 20, quick)
    await tick(80)
    expect(order).toEqual(['start primeira'])

    release()
    expect(await Promise.all([first, second, third])).toEqual([
      'primeira',
      null,
      'segunda\nterceira',
    ])
    expect(order).toEqual(['start primeira', 'end primeira', 'start segunda\nterceira'])
  })

  it('goes on answering the conversation after an answer fails', async () => {
    const { answer } = recorder()
    const buffer = new TurnBuffer()
    await expect(
      buffer.take('c1', part('m1', 'Oi'), 10, async () => {
        throw new Error('sem resposta')
      }),
    ).rejects.toThrow('sem resposta')
    expect(await buffer.take('c1', part('m2', 'Alguém aí?'), 10, answer)).toBe('Alguém aí?')
  })
})
