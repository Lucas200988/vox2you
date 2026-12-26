/**
 * USD per 1M tokens. Editable; unknown models cost 0 (logged as unknown). `cacheRead` is the multiplier
 * on the input price for prompt-cache hits (0.1 unless listed); cache writes cost 1.25x the input price
 * when kept for 5 minutes and 2x when kept for one hour.
 */
export const MODEL_PRICING: Record<string, { input: number; output: number; cacheRead?: number }> = {
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.05 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.05 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.05 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.05 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  mock: { input: 0, output: 0 },
}

/** Exact id first, else the longest known prefix (so "claude-opus-5-5" never prices as "claude-opus-5"). */
function pricingFor(model: string) {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model]
  const key = Object.keys(MODEL_PRICING)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0]
  return key ? MODEL_PRICING[key] : undefined
}

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  /** Every token written to the cache */
  cacheWriteTokens = 0,
  /** Of those, the ones written with the one-hour lifetime */
  cacheWrite1hTokens = 0,
): number {
  const p = pricingFor(model)
  if (!p) return 0
  const perMillion =
    inputTokens * p.input +
    (cacheWriteTokens - cacheWrite1hTokens) * p.input * 1.25 +
    cacheWrite1hTokens * p.input * 2 +
    cacheReadTokens * p.input * (p.cacheRead ?? 0.1) +
    outputTokens * p.output
  return Number((perMillion / 1_000_000).toFixed(6))
}
