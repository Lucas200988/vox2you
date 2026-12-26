import { describe, expect, it } from 'vitest'
import { estimateCostUsd } from './pricing.js'

describe('estimateCostUsd', () => {
  it('prices the exact model before a shorter prefix', () => {
    // 1M input tokens: Opus 5.5 is $4, Opus 5 is $5
    expect(estimateCostUsd('claude-opus-5-5', 1_000_000, 0)).toBe(4)
    expect(estimateCostUsd('claude-opus-5', 1_000_000, 0)).toBe(5)
    expect(estimateCostUsd('claude-sonnet-5-5', 0, 1_000_000)).toBe(10)
  })

  it('prices Sonnet 5.6 like Sonnet 5.5, cache reads included', () => {
    expect(estimateCostUsd('claude-sonnet-5-6', 1_000_000, 0)).toBe(2)
    expect(estimateCostUsd('claude-sonnet-5-6', 0, 1_000_000)).toBe(10)
    // reads at 0.05x of the input price, not the 0.1x of the "claude-sonnet-5" prefix
    expect(estimateCostUsd('claude-sonnet-5-6', 0, 0, 1_000_000, 0)).toBe(0.1)
  })

  it('bills cache writes at 1.25x and cache reads at the model multiplier', () => {
    // Sonnet 5.5: $2 input, reads at 0.05x = $0.10, writes at 1.25x = $2.50
    expect(estimateCostUsd('claude-sonnet-5-5', 0, 0, 1_000_000, 0)).toBe(0.1)
    expect(estimateCostUsd('claude-sonnet-5-5', 0, 0, 0, 1_000_000)).toBe(2.5)
    // other models read at 0.1x: Haiku 4.5 $1 -> $0.10
    expect(estimateCostUsd('claude-haiku-4-5', 0, 0, 1_000_000, 0)).toBe(0.1)
  })

  it('bills the cache writes kept for one hour at 2x, and only those', () => {
    // Sonnet 5.6: $2 input; a one-hour write is $4, a five-minute write $2.50
    expect(estimateCostUsd('claude-sonnet-5-6', 0, 0, 0, 1_000_000, 1_000_000)).toBe(4)
    expect(estimateCostUsd('claude-sonnet-5-6', 0, 0, 0, 1_000_000, 400_000)).toBe(3.1)
    // Haiku 5.5: $0.10 input, so $0.20 for the hour; reads at 0.1x = $0.01
    expect(estimateCostUsd('claude-haiku-5-5', 0, 0, 0, 1_000_000, 1_000_000)).toBe(0.2)
    expect(estimateCostUsd('claude-haiku-5-5', 0, 0, 1_000_000, 0)).toBe(0.01)
  })

  it('returns 0 for unknown models', () => {
    expect(estimateCostUsd('some-model', 1000, 1000)).toBe(0)
  })
})
