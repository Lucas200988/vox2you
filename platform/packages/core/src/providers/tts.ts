export interface SpeechRequest {
  text: string
  /** Provider voice id (OpenAI: marin, coral, shimmer, sage, …) */
  voice?: string
  language?: string
}

export interface SpeechResult {
  audio: Buffer
  mimeType: string
  /** What the model actually said, when the provider reports it (used to check it read the text as is) */
  transcript?: string
  durationSec?: number
  costUsd?: number
  provider: string
}

export interface TextToSpeechProvider {
  readonly name: string
  synthesize(request: SpeechRequest): Promise<SpeechResult>
}
