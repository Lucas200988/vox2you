import { describe, expect, it } from 'vitest'
import { OpenAIRealtimeTtsProvider, pcmToWav, type RealtimeSocket } from './openai-realtime.js'

/** Socket double: records what was sent and lets the test push server events. */
function fakeSocket() {
  const sent: Array<Record<string, unknown>> = []
  let closed = false
  const socket: RealtimeSocket = {
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => void sent.push(JSON.parse(data) as Record<string, unknown>),
    close: () => {
      closed = true
    },
  }
  const emit = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })
  return { socket, sent, emit, isClosed: () => closed }
}

describe('OpenAIRealtimeTtsProvider', () => {
  it('asks the realtime model to read the text and returns the audio as WAV', async () => {
    const f = fakeSocket()
    let url = ''
    let headers: Record<string, string> = {}
    const tts = new OpenAIRealtimeTtsProvider({
      apiKey: 'sk-test',
      connect: (u, h) => {
        url = u
        headers = h
        return f.socket
      },
    })
    const pending = tts.synthesize({ text: 'Oi, Felipe! Que bom falar com você.', voice: 'coral' })
    f.socket.onopen?.({})
    const pcm = Buffer.alloc(48_000) // 1 second of 24 kHz 16-bit mono
    f.emit({ type: 'response.output_audio.delta', delta: pcm.subarray(0, 24_000).toString('base64') })
    f.emit({ type: 'response.output_audio.delta', delta: pcm.subarray(24_000).toString('base64') })
    f.emit({ type: 'response.output_audio_transcript.done', transcript: 'Oi, Felipe! Que bom falar com você.' })
    f.emit({
      type: 'response.done',
      response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 500, output_token_details: { audio_tokens: 480, text_tokens: 20 } } },
    })
    const res = await pending

    expect(url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini')
    expect(headers['Authorization']).toBe('Bearer sk-test')
    expect(f.sent.map((e) => e['type'])).toEqual(['session.update', 'conversation.item.create', 'response.create'])
    const session = f.sent[0]!['session'] as { type: string; audio: { output: { voice: string; format: unknown } } }
    expect(session.type).toBe('realtime')
    expect(session.audio.output).toEqual({ format: { type: 'audio/pcm', rate: 24000 }, voice: 'coral' })
    expect(JSON.stringify(f.sent[1])).toContain('Oi, Felipe! Que bom falar com você.')

    expect(res.mimeType).toBe('audio/wav')
    expect(res.audio.subarray(0, 4).toString()).toBe('RIFF')
    expect(res.audio.length).toBe(44 + 48_000)
    expect(res.durationSec).toBe(1)
    expect(res.transcript).toBe('Oi, Felipe! Que bom falar com você.')
    // 100 text in × 0.60 + 20 text out × 2.40 + 480 audio out × 20, per million
    expect(res.costUsd).toBeCloseTo((100 * 0.6 + 20 * 2.4 + 480 * 20) / 1_000_000, 9)
    expect(f.isClosed()).toBe(true)
  })

  it('fails on an API error, an incomplete response, no audio, or a dropped connection', async () => {
    const run = (drive: (f: ReturnType<typeof fakeSocket>) => void) => {
      const f = fakeSocket()
      const p = new OpenAIRealtimeTtsProvider({ apiKey: 'k', connect: () => f.socket }).synthesize({ text: 'oi' })
      f.socket.onopen?.({})
      drive(f)
      return p
    }
    await expect(run((f) => f.emit({ type: 'error', error: { message: 'invalid voice' } }))).rejects.toThrow(/invalid voice/)
    await expect(run((f) => f.emit({ type: 'response.done', response: { status: 'failed' } }))).rejects.toThrow(/failed/)
    await expect(run((f) => f.emit({ type: 'response.done', response: { status: 'completed' } }))).rejects.toThrow(/áudio/)
    await expect(run((f) => f.socket.onclose?.({ code: 1006 }))).rejects.toThrow(/1006/)
  })

  it('wraps PCM in a valid WAV header', () => {
    const wav = pcmToWav(Buffer.alloc(10), 24_000)
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.readUInt32LE(24)).toBe(24_000)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(40)).toBe(10)
  })
})
