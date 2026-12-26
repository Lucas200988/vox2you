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
      // kept for one hour: the next WhatsApp message rarely comes within five minutes
      { type: 'text', text: 'REFERENCIA', cache_control: { type: 'ephemeral', ttl: '1h' } },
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

  it('bills a one-hour cache write at twice the input price and a five-minute one at 1.25x', async () => {
    const answer = (oneHour: number, fiveMinutes: number) => () => ({
      model: 'claude-sonnet-5-6',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: oneHour + fiveMinutes,
        cache_creation: {
          ephemeral_1h_input_tokens: oneHour,
          ephemeral_5m_input_tokens: fiveMinutes,
        },
      },
      stop_reason: 'end_turn',
    })
    const request = {
      model: 'claude-sonnet-5-6',
      task: 'generate',
      systemPrefix: 'REFERENCIA',
      system: 'INSTRUCOES',
      messages: [{ role: 'user' as const, content: 'oi' }],
    }

    const hour = new AnthropicLLMProvider({ apiKey: 'k' })
    stub(hour, answer(8000, 0))
    const written = await hour.complete(request)
    // 100 input * $2 + 8000 one-hour writes * $4 + 10 output * $10, per million
    expect(written.costUsd).toBeCloseTo((100 * 2 + 8000 * 4 + 10 * 10) / 1_000_000, 9)
    expect(written.usage.cacheWriteTokens).toBe(8000)
    expect(written.usage.cacheWrite1hTokens).toBe(8000)

    const fiveMinutes = new AnthropicLLMProvider({ apiKey: 'k', cacheTtl: '5m' })
    const create = stub(fiveMinutes, answer(0, 8000))
    const res = await fiveMinutes.complete(request)
    const [params] = create.mock.calls[0] as unknown as [
      { system: Array<{ cache_control?: unknown }> },
    ]
    expect(params.system[0]!.cache_control).toEqual({ type: 'ephemeral' })
    // 100 input * $2 + 8000 five-minute writes * $2.50 + 10 output * $10, per million
    expect(res.costUsd).toBeCloseTo((100 * 2 + 8000 * 2.5 + 10 * 10) / 1_000_000, 9)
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

  it('turns thinking off for the mechanical tasks on Haiku 5.5, and only there', async () => {
    const p = new AnthropicLLMProvider({ apiKey: 'k' })
    const create = stub(p)
    const sent = async (model: string, task: string) => {
      await p.complete({ model, task, system: 'S', messages: [{ role: 'user', content: 'oi' }] })
      return (create.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0]
    }
    // their token limits were sized for Haiku 4.5, which did not think: thinking would eat them
    for (const task of ['classify', 'extract', 'summarize', 'validate', 'describe_image'])
      expect((await sent('claude-haiku-5-5', task))['thinking'], task).toEqual({ type: 'disabled' })
    // a reply written by Haiku 5.5 keeps the model's own (adaptive) thinking
    expect((await sent('claude-haiku-5-5', 'generate'))['thinking']).toBeUndefined()
    // models that do not think by default, or cannot have it turned off, get no such field
    expect((await sent('claude-haiku-4-5', 'classify'))['thinking']).toBeUndefined()
    expect((await sent('claude-sonnet-5-6', 'classify'))['thinking']).toBeUndefined()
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
