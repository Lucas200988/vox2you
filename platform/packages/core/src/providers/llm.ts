export interface LLMImage {
  /** image/jpeg | image/png | image/gif | image/webp */
  mediaType: string
  /** base64, no data: prefix */
  data: string
}

export interface LLMMessage {
  role: 'user' | 'assistant'
  content: string
  /** Pictures shown to the model together with this (user) message */
  images?: LLMImage[]
}

export interface LLMToolDefinition {
  name: string
  description: string
  /** JSON Schema for the tool input */
  inputSchema: Record<string, unknown>
}

export interface LLMToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

export interface LLMRequest {
  model: string
  system?: string
  /**
   * Stable text (sales brain, catalog, fixed instructions) sent before `system` and marked for
   * prompt caching: it is identical for every message of an agent, so later calls read it from
   * cache at a fraction of the input price. Providers without caching simply prepend it.
   */
  systemPrefix?: string
  /** Reasoning effort on models that support it (generation runs at `low`: short chat replies) */
  effort?: 'low' | 'medium' | 'high'
  messages: LLMMessage[]
  maxTokens?: number
  temperature?: number
  tools?: LLMToolDefinition[]
  /** Force a structured JSON response matching this schema (implemented via forced tool use or JSON mode). */
  jsonSchema?: { name: string; schema: Record<string, unknown> }
  /** Logical task name for routing/tracing/mocks: classify | extract | generate | validate | summarize | evaluate | copilot */
  task?: string
  metadata?: Record<string, string>
}

export interface LLMUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  /** Every token written to the cache in this call */
  cacheWriteTokens?: number
  /** Of those, the ones kept for one hour (billed at 2x the input price; the rest at 1.25x) */
  cacheWrite1hTokens?: number
}

export interface LLMResponse {
  text: string
  /** Parsed JSON when jsonSchema was requested */
  json?: unknown
  toolCalls: LLMToolCall[]
  usage: LLMUsage
  model: string
  provider: string
  latencyMs: number
  costUsd: number
  stopReason: string
}

export interface LLMProvider {
  readonly name: string
  complete(request: LLMRequest): Promise<LLMResponse>
}

export interface ModelRouting {
  classify: string
  extract: string
  generate: string
  validate: string
  summarize: string
  evaluate: string
  copilot: string
}
