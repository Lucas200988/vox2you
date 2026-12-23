'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/** Longest voice note the CRM records: as 16 kHz mono it stays under the 16 MB attachment limit */
export const MAX_VOICE_SECONDS = 300
const SAMPLE_RATE = 16000

export interface VoiceNote {
  blob: Blob
  durationSec: number
}

/** Mono 16-bit PCM in a WAV container: the format the server's voice-note path already converts. */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true) // size of the format block
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // one channel
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // bytes per second
  view.setUint16(32, 2, true) // bytes per sample
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return buffer
}

/**
 * Whatever the browser recorded (WebM, Ogg or MP4, depending on the browser) → mono WAV, which
 * plays back in any browser and is what the WhatsApp gateway turns into a voice note.
 */
async function toWav(recorded: Blob): Promise<VoiceNote> {
  let ctx: AudioContext
  try {
    // decoding in a 16 kHz context resamples the recording to it
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
  } catch {
    ctx = new AudioContext()
  }
  try {
    const audio = await ctx.decodeAudioData(await recorded.arrayBuffer())
    const mono = new Float32Array(audio.length)
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const channel = audio.getChannelData(c)
      for (let i = 0; i < channel.length; i++)
        mono[i] = (mono[i] ?? 0) + (channel[i] ?? 0) / audio.numberOfChannels
    }
    return {
      blob: new Blob([encodeWav(mono, audio.sampleRate)], { type: 'audio/wav' }),
      durationSec: audio.duration,
    }
  } finally {
    void ctx.close()
  }
}

function microphoneError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'Permita o uso do microfone no navegador para gravar áudio.'
  if (name === 'NotFoundError') return 'Nenhum microfone encontrado neste aparelho.'
  return 'Não foi possível acessar o microfone.'
}

interface Session {
  recorder: MediaRecorder
  timer: number
  /** Set once: the first of "send" and "discard" wins */
  ending: boolean
  deliver: boolean
}

/**
 * Records a voice note from the microphone. `stop` ends the recording and hands the note to
 * `onRecorded`; `cancel` (and leaving the screen) throws it away.
 */
export function useVoiceRecorder(handlers: {
  onRecorded: (note: VoiceNote) => void
  onError: (message: string) => void
}) {
  const [recording, setRecording] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const session = useRef<Session | null>(null)
  const latest = useRef(handlers)
  useEffect(() => {
    latest.current = handlers
  })

  const end = useCallback((deliver: boolean) => {
    const s = session.current
    if (!s || s.ending) return
    s.ending = true
    s.deliver = deliver
    window.clearInterval(s.timer)
    if (s.recorder.state !== 'inactive') s.recorder.stop()
  }, [])

  const start = useCallback(async () => {
    if (session.current) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
      return latest.current.onError('Este navegador não grava áudio.')
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      return latest.current.onError(microphoneError(err))
    }
    // a second click while the permission prompt was open
    if (session.current) return stream.getTracks().forEach((t) => t.stop())

    const recorder = new MediaRecorder(stream)
    const chunks: Blob[] = []
    const startedAt = Date.now()
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    recorder.onstop = () => {
      const deliver = session.current?.deliver ?? false
      session.current = null
      stream.getTracks().forEach((t) => t.stop())
      setRecording(false)
      setSeconds(0)
      if (!deliver) return
      if (Date.now() - startedAt < 1000) return latest.current.onError('Gravação muito curta.')
      toWav(new Blob(chunks, { type: recorder.mimeType })).then(
        (note) => latest.current.onRecorded(note),
        () => latest.current.onError('Não foi possível preparar o áudio gravado.'),
      )
    }
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000)
      setSeconds(elapsed)
      if (elapsed >= MAX_VOICE_SECONDS) end(true)
    }, 250)
    session.current = { recorder, timer, ending: false, deliver: false }
    recorder.start()
    setRecording(true)
  }, [end])

  // leaving the conversation throws away a recording in progress
  useEffect(() => () => end(false), [end])

  const stop = useCallback(() => end(true), [end])
  const cancel = useCallback(() => end(false), [end])
  return { recording, seconds, start, stop, cancel }
}
