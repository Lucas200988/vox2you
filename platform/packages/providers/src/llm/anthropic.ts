import Anthropic from '@anthropic-ai/sdk'
import type { LLMProvider, LLMRequest, LLMResponse } from '@vox/core'
import { ProviderError } from '@vox/core'
import { safeJsonParse } from '@vox/shared'
import { estimateCostUsd } from './pricing.js'

export interface AnthropicProviderOptions {
  apiKey?: string
  /** Effort applied to cheap tasks (classify/extract/summarize) on models that support it */
  cheapTaskEffort?: 'low' | 'medium'
  timeoutMs?: number
  /**
   * How long the cached prefix lives. One hour by default: WhatsApp replies come minutes apart, and
   * a 5-minute entry would be written again (at 1.25x the input price) by most messages. The
   * one-hour write costs 2x, so `5m` only pays off when messages arrive less than 5 minutes apart.
   */
  cacheTtl?: '5m' | '1h'
}

const CHEAP_TASKS = new Set(['classify', 'extract', 'summarize', 'validate', 'describe_image'])
// Haiku 5.5 thinks by default and the thinking counts toward max_tokens. The mechanical tasks ran
// without it on Haiku 4.5 and their token limits are sized for that, so they keep it off (the API
// accepts that at effort `high` or below, and these tasks run at `low` or `medium`).
const THINKING_OFF_ON_CHEAP_TASKS = /^claude-haiku-5/
const SUPPORTS_EFFORT = /^claude-(opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|haiku-5|fable)/
// Newer models reject non-default sampling parameters (Haiku 5.5 included)
const SUPPORTS_TEMPERATURE = /^claude-(haiku-4|haiku-3|sonnet-4-5|opus-4-5|3)/
// Models whose safety classifiers may decline a request; with server-side fallbacks the API re-runs a
// declined request on another model inside the same call instead of returning an empty refusal.
const SUPPORTS_FALLBACK = /^claude-(sonnet-5-[56]|opus-5|fable-5-[12])/
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

/**
 * Anthropic adapter. Structured output uses `output_config.format` (json_schema); when a schema is
 * rejected by the API we transparently fall back to instruction-based JSON (the prompts already
 * demand JSON) so the pipeline keeps working.
 */
export class AnthropicLLMProvider implements LLMProvider {
  readonly name = 'anthropic'
  private readonly client: Anthropic
  private readonly schemaUnsupported = new Set<string>()
  private fallbacksRejected = false

  constructor(private readonly opts: AnthropicProviderOptions = {}) {
    this.client = new Anthropic({ apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 60_000, maxRetries: 2 })
  }

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const started = Date.now()
    const useSchema = !!req.jsonSchema && !this.schemaUnsupported.has(req.jsonSchema.name)
    try {
      const response = await this.create(req, useSchema)
      return this.toResponse(req, response, started)
    } catch (err) {
      // An account or API version that rejects server-side fallbacks keeps working without them
      if (err instanceof Anthropic.BadRequestError && /fallback/i.test(err.message) && !this.fallbacksRejected) {
        this.fallbacksRejected = true
        return this.complete(req)
      }
      if (useSchema && err instanceof Anthropic.BadRequestError && /output_config|schema|format/i.test(err.message)) {
        this.schemaUnsupported.add(req.jsonSchema!.name)
        const response = await this.create(req, false)
        return this.toResponse(req, response, started)
      }
      if (err instanceof Anthropic.APIError) throw new ProviderError('anthropic', `${err.status} ${err.message}`)
      throw err
    }
  }

  private create(req: LLMRequest, useSchema: boolean) {
    const cheap = req.task ? CHEAP_TASKS.has(req.task) : false
    const cacheControl =
      this.opts.cacheTtl === '5m'
        ? { type: 'ephemeral' as const }
        : { type: 'ephemeral' as const, ttl: '1h' as const }
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: req.model,
      max_tokens: req.maxTokens ?? 1024,
      system: req.systemPrefix
        ? [
            // stable text first, cached; what belongs to this message comes after it, uncached
            { type: 'text', text: req.systemPrefix, cache_control: cacheControl },
            ...(req.system ? [{ type: 'text' as const, text: req.system }] : []),
          ]
        : req.system,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: m.images?.length
          ? [
              ...m.images.map((img) => ({
                type: 'image' as const,
                source: { type: 'base64' as const, media_type: img.mediaType as 'image/jpeg', data: img.data },
              })),
              { type: 'text' as const, text: m.content },
            ]
          : m.content,
      })),
      metadata: req.metadata?.['runId'] ? { user_id: req.metadata['runId'] } : undefined,
    }
    if (req.temperature !== undefined && SUPPORTS_TEMPERATURE.test(req.model)) params.temperature = req.temperature
    if (cheap && THINKING_OFF_ON_CHEAP_TASKS.test(req.model)) params.thinking = { type: 'disabled' }
    if (req.tools?.length) {
      params.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema }))
    }
    const outputConfig: Record<string, unknown> = {}
    const effort = req.effort ?? (cheap ? (this.opts.cheapTaskEffort ?? 'low') : undefined)
    if (SUPPORTS_EFFORT.test(req.model) && effort) outputConfig['effort'] = effort
    if (useSchema && req.jsonSchema) outputConfig['format'] = { type: 'json_schema', schema: req.jsonSchema.schema }
    if (Object.keys(outputConfig).length) (params as unknown as { output_config: unknown }).output_config = outputConfig
    if (SUPPORTS_FALLBACK.test(req.model) && !this.fallbacksRejected) {
      ;(params as unknown as { fallbacks: string }).fallbacks = 'default'
      return this.client.messages.create(params, { headers: { 'anthropic-beta': FALLBACK_BETA } })
    }
    return this.client.messages.create(params)
  }

  private toResponse(req: LLMRequest, response: Anthropic.Message, started: number): LLMResponse {
    let text = ''
    const toolCalls: LLMResponse['toolCalls'] = []
    for (const block of response.content) {
      if (block.type === 'text') text += block.text
      else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> })
    }
    const usage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? undefined,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? undefined,
      cacheWrite1hTokens: response.usage.cache_creation?.ephemeral_1h_input_tokens ?? undefined,
    }
    return {
      text,
      json: req.jsonSchema ? safeJsonParse(text) ?? undefined : undefined,
      toolCalls,
      usage,
      model: response.model,
      provider: this.name,
      latencyMs: Date.now() - started,
      costUsd: estimateCostUsd(
        response.model,
        usage.inputTokens,
        usage.outputTokens,
        usage.cacheReadTokens,
        usage.cacheWriteTokens,
        usage.cacheWrite1hTokens,
      ),
      stopReason: response.stop_reason ?? 'end_turn',
    }
  }
}
