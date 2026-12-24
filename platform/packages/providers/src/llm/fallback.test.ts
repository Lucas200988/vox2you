import type { LLMProvider, LLMRequest, LLMResponse } from '@vox/core'
import { describe, expect, it } from 'vitest'
import { FallbackLLMProvider, mapModel } from './fallback.js'

const RESERVE = { 'claude-sonnet': 'gpt-4.1', 'claude-haiku': 'gpt-4.1-mini' }

function provider(name: string, fail = false): LLMProvider & { seen: string[] } {
  const seen: string[] = []
  return {
    name,
    seen,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      seen.push(req.model)
      if (fail) throw new Error(`${name} fora do ar`)
      return {
        text: 'ok',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        model: req.model,
        provider: name,
        latencyMs: 1,
        costUsd: 0,
        stopReason: 'end_turn',
      }
    },
  }
}

describe('mapModel', () => {
  it('maps a version released after the code by the family prefix', () => {
    expect(mapModel(RESERVE, 'claude-sonnet-5-6')).toBe('gpt-4.1')
    expect(mapModel(RESERVE, 'claude-sonnet-5-5')).toBe('gpt-4.1')
    expect(mapModel(RESERVE, 'claude-haiku-5-5')).toBe('gpt-4.1-mini')
  })

  it('prefers the exact id, then the longest prefix', () => {
    const map = {
      ...RESERVE,
      'claude-sonnet-5': 'gpt-4.1-mini',
      'claude-sonnet-5-6': 'gpt-4o-mini',
    }
    expect(mapModel(map, 'claude-sonnet-5-6')).toBe('gpt-4o-mini')
    expect(mapModel(map, 'claude-sonnet-5-5')).toBe('gpt-4.1-mini')
    expect(mapModel(map, 'claude-sonnet-4-6')).toBe('gpt-4.1')
  })

  it('leaves a model no entry covers, and any model without a map', () => {
    expect(mapModel(RESERVE, 'gpt-4.1')).toBe('gpt-4.1')
    expect(mapModel(undefined, 'claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
  })
})

describe('FallbackLLMProvider', () => {
  it('answers with the reserve provider, on a model it knows, when the first one fails', async () => {
    const anthropic = provider('anthropic', true)
    const openai = provider('openai')
    const llm = new FallbackLLMProvider([anthropic, openai], { modelMap: { openai: RESERVE } })
    const res = await llm.complete({
      model: 'claude-sonnet-5-6',
      messages: [{ role: 'user', content: 'oi' }],
    })
    expect(res.provider).toBe('openai')
    expect(anthropic.seen).toEqual(['claude-sonnet-5-6'])
    expect(openai.seen).toEqual(['gpt-4.1'])
  })

  it('keeps the requested model on the first provider', async () => {
    const anthropic = provider('anthropic')
    const openai = provider('openai')
    const llm = new FallbackLLMProvider([anthropic, openai], { modelMap: { openai: RESERVE } })
    const res = await llm.complete({
      model: 'claude-sonnet-5-6',
      messages: [{ role: 'user', content: 'oi' }],
    })
    expect(res.model).toBe('claude-sonnet-5-6')
    expect(openai.seen).toEqual([])
  })
})
