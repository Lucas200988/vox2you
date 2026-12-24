import Anthropic from '@anthropic-ai/sdk'
import { describe, expect, it, vi } from 'vitest'
import { AnthropicLLMProvider } from './anthropic.js'

function stub(provider: AnthropicLLMProvider, impl?: (params: unknown) => unknown) {
  const create = vi.fn(async (params: unknown) => {
    if (impl) return impl(params)
    return {
      model: (params as { model: string }).model,
      content: [{ type: 'text', text: '{"ok":true}' }],
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 4000,
        cache_creation_input_tokens: 0,
      },
      stop_reason: 'end_turn',
    }
  })
  ;(
    provider as unknown as { client: { messages: { create: typeof create } } }
  ).client.messages.create = create
  return create
}

describe('AnthropicLLMProvider', () => {
  it('sends the stable prefix as a cached system block, effort and server-side fallbacks', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    const create = stub(p)
    const res = await p.complete({
      model: 'claude-sonnet-5-5',
      task: 'generate',
      systemPrefix: 'REFERENCIA',
      system: 'INSTRUCOES',
      effort: 'low',
      temperature: 0.5,
      messages: [{ role: 'user', content: 'oi' }],
    })
    const [params, options] = create.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { headers: Record<string, string> },
    ]
    expect(params['system']).toEqual([
      { type: 'text', text: 'REFERENCIA', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'INSTRUCOES' },
    ])
    expect(params['output_config']).toEqual({ effort: 'low' })
    expect(params['temperature']).toBeUndefined()
    expect(params['fallbacks']).toBe('default')
    expect(options.headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01')
    // 100 input * $2 + 4000 cache reads * $0.10 + 10 output * $10, per million
    expect(res.costUsd).toBeCloseTo((100 * 2 + 4000 * 0.1 + 10 * 10) / 1_000_000, 9)
    expect(res.usage.cacheReadTokens).toBe(4000)
  })

  it('runs Sonnet 5.6 with effort and server-side fallbacks, and nothing the model rejects', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    const create = stub(p)
    const res = await p.complete({
      model: 'claude-sonnet-5-6',
      task: 'generate',
      system: 'S',
      effort: 'low',
      temperature: 0.5,
      messages: [{ role: 'user', content: 'oi' }],
    })
    const [params, options] = create.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { headers: Record<string, string> },
    ]
    expect(params['model']).toBe('claude-sonnet-5-6')
    expect(params['output_config']).toEqual({ effort: 'low' })
    // thinking is always on (never sent as off), no sampling parameters, no forced tool choice
    expect(params['thinking']).toBeUndefined()
    expect(params['temperature']).toBeUndefined()
    expect(params['tool_choice']).toBeUndefined()
    expect(params['fallbacks']).toBe('default')
    expect(options.headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01')
    // 100 input * $2 + 4000 cache reads * $0.10 + 10 output * $10, per million
    expect(res.costUsd).toBeCloseTo((100 * 2 + 4000 * 0.1 + 10 * 10) / 1_000_000, 9)
  })

  it('keeps a plain system string and no temperature on Haiku 5.5', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    const create = stub(p)
    await p.complete({
      model: 'claude-haiku-5-5',
      task: 'classify',
      system: 'S',
      temperature: 0.2,
      messages: [{ role: 'user', content: 'oi' }],
    })
    const [params, options] = create.mock.calls[0] as unknown as [Record<string, unknown>, unknown]
    expect(params['system']).toBe('S')
    expect(params['temperature']).toBeUndefined()
    expect(params['output_config']).toEqual({ effort: 'low' })
    expect(params['fallbacks']).toBeUndefined()
    expect(options).toBeUndefined()
  })

  it('retries without fallbacks when the API rejects them', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    let first = true
    const create = stub(p, (params) => {
      if (first) {
        first = false
        throw new Anthropic.BadRequestError(
          400,
          {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'fallbacks: unknown field' },
          },
          'fallbacks: unknown field',
          new Headers(),
        )
      }
      return {
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        _params: params,
      }
    })
    const res = await p.complete({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'oi' }],
    })
    expect(res.text).toBe('ok')
    expect(create).toHaveBeenCalledTimes(2)
    expect(
      (create.mock.calls[1] as unknown as [Record<string, unknown>])[0]['fallbacks'],
    ).toBeUndefined()
  })
  it('sends pictures as image blocks before the text of the message', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    const create = stub(p)
    await p.complete({
      model: 'claude-haiku-4-5',
      task: 'describe_image',
      messages: [{ role: 'user', content: 'Descreva a imagem.', images: [{ mediaType: 'image/jpeg', data: 'QUJD' }] }],
    })
    const params = (create.mock.calls[0] as unknown as [{ messages: Array<{ content: unknown }> }])[0]
    expect(params.messages[0]!.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
      { type: 'text', text: 'Descreva a imagem.' },
    ])
  })
})
