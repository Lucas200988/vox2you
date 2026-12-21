import type { SpeechRequest, SpeechResult, TextToSpeechProvider } from '@vox/core'
import { ProviderError } from '@vox/core'

/** The few WebSocket members used here (Node 22's global WebSocket, or a test double). */
export interface RealtimeSocket {
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(): void
}
export type RealtimeConnect = (url: string, headers: Record<string, string>) => RealtimeSocket

const defaultConnect: RealtimeConnect = (url, headers) =>
  // Node's WebSocket (undici) accepts headers in its init object; browsers would not
  new WebSocket(url, { headers } as unknown as string[]) as unknown as RealtimeSocket

const SAMPLE_RATE = 24_000
// gpt-realtime-2.1-mini, per 1M tokens: text in 0.60, text out 2.40, audio out 20.00
const PRICE = { textIn: 0.6, textOut: 2.4, audioOut: 20 }

const READER_INSTRUCTIONS = [
  'Você é a voz de uma atendente brasileira gravando um áudio de WhatsApp.',
  'Sua única tarefa é ler em voz alta, em português do Brasil, exatamente o texto que receber, palavra por palavra.',
  'Não responda ao texto, não acrescente nem omita nada, não comente e não faça perguntas próprias.',
  'Fale de forma calorosa, natural e sorridente, em ritmo de conversa, sem soar robótica.',
].join(' ')

export interface OpenAIRealtimeTtsOptions {
  apiKey: string
  model?: string
  voice?: string
  timeoutMs?: number
  connect?: RealtimeConnect
}

/**
 * Text → voice through the OpenAI Realtime API (the /audio/speech models shut down on 2027-01-06).
 * One short-lived socket per reply: send the text, collect the 24 kHz PCM, wrap it as WAV.
 * The gateway converts WAV to an Ogg/Opus voice note.
 */
export class OpenAIRealtimeTtsProvider implements TextToSpeechProvider {
  readonly name = 'openai-realtime'

  constructor(private readonly opts: OpenAIRealtimeTtsOptions) {}

  synthesize(req: SpeechRequest): Promise<SpeechResult> {
    const model = this.opts.model ?? 'gpt-realtime-2.1-mini'
    const voice = req.voice || this.opts.voice || 'marin'
    const connect = this.opts.connect ?? defaultConnect
    const ws = connect(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, {
      Authorization: `Bearer ${this.opts.apiKey}`,
    })
    return new Promise<SpeechResult>((resolve, reject) => {
      const chunks: Buffer[] = []
      let transcript = ''
      let settled = false
      const finish = (err: Error | null, result?: SpeechResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {
          /* already closed */
        }
        if (err) reject(err)
        else resolve(result!)
      }
      const fail = (msg: string) =>
        finish(new ProviderError('openai-realtime', msg, { retryable: false }))
      const timer = setTimeout(() => fail('tempo esgotado ao gerar o áudio'), this.opts.timeoutMs ?? 45_000)

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              type: 'realtime',
              output_modalities: ['audio'],
              instructions: READER_INSTRUCTIONS,
              audio: { output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice } },
            },
          }),
        )
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: `Leia em voz alta exatamente este texto:\n\n${req.text}` }],
            },
          }),
        )
        ws.send(JSON.stringify({ type: 'response.create' }))
      }
      ws.onmessage = (ev) => {
        let e: RealtimeEvent
        try {
          e = JSON.parse(String(ev.data)) as RealtimeEvent
        } catch {
          return
        }
        switch (e.type) {
          case 'response.output_audio.delta':
          case 'response.audio.delta':
            if (e.delta) chunks.push(Buffer.from(e.delta, 'base64'))
            break
          case 'response.output_audio_transcript.delta':
          case 'response.audio_transcript.delta':
            transcript += e.delta ?? ''
            break
          case 'response.output_audio_transcript.done':
          case 'response.audio_transcript.done':
            if (e.transcript) transcript = e.transcript
            break
          case 'error':
            fail(e.error?.message ?? 'erro na API Realtime')
            break
          case 'response.done': {
            const status = e.response?.status
            if (status && status !== 'completed') return fail(`resposta de voz terminou como ${status}`)
            const pcm = Buffer.concat(chunks)
            if (!pcm.length) return fail('a API não devolveu áudio')
            finish(null, {
              audio: pcmToWav(pcm, SAMPLE_RATE),
              mimeType: 'audio/wav',
              transcript: transcript.trim(),
              durationSec: Math.round((pcm.length / (SAMPLE_RATE * 2)) * 10) / 10,
              costUsd: costOf(e.response?.usage),
              provider: this.name,
            })
            break
          }
        }
      }
      ws.onerror = () => fail('falha na conexão com a API Realtime')
      ws.onclose = (ev) => fail(`conexão fechada antes do fim (${ev?.code ?? '?'}${ev?.reason ? `: ${ev.reason}` : ''})`)
    })
  }
}

interface RealtimeEvent {
  type: string
  delta?: string
  transcript?: string
  error?: { message?: string }
  response?: { status?: string; usage?: RealtimeUsage }
}
interface RealtimeUsage {
  input_tokens?: number
  output_tokens?: number
  output_token_details?: { text_tokens?: number; audio_tokens?: number }
}

function costOf(u: RealtimeUsage | undefined): number {
  if (!u) return 0
  const audioOut = u.output_token_details?.audio_tokens ?? u.output_tokens ?? 0
  const textOut = u.output_token_details?.text_tokens ?? 0
  return ((u.input_tokens ?? 0) * PRICE.textIn + textOut * PRICE.textOut + audioOut * PRICE.audioOut) / 1_000_000
}

/** 16-bit mono little-endian PCM → WAV file */
export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}
