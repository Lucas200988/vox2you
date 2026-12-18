import { describe, expect, it } from 'vitest'
import { createProvidersFromEnv } from './factory.js'
import { tenantProviderEnv } from './tenant-providers.js'

/** What a freshly bootstrapped server carries in `.env` before any key exists. */
const bootstrapped = { NODE_ENV: 'test', LLM_PROVIDER: 'mock', EMBEDDING_PROVIDER: 'hash' }

describe('tenantProviderEnv', () => {
  it('puts the agent on OpenAI when that is the only AI key saved in the CRM', () => {
    const env = tenantProviderEnv(bootstrapped, {
      EMBEDDING_PROVIDER: 'openai',
      STT_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test',
    })
    expect(env.LLM_PROVIDER).toBe('openai')
    expect(createProvidersFromEnv(env).status.llm).toBe('openai')
  })

  it('keeps Anthropic primary when the CRM has its key', () => {
    const env = tenantProviderEnv(bootstrapped, {
      LLM_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      OPENAI_API_KEY: 'sk-test',
    })
    expect(env.LLM_PROVIDER).toBe('anthropic')
  })

  it('keeps a working Anthropic setup from .env', () => {
    const env = tenantProviderEnv(
      { NODE_ENV: 'test', LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-env' },
      { OPENAI_API_KEY: 'sk-test' },
    )
    expect(env.LLM_PROVIDER).toBe('anthropic')
  })

  it('leaves the simulator alone when the account saved no AI key', () => {
    const env = tenantProviderEnv(bootstrapped, { SLACK_WEBHOOK_URL: 'https://hooks.example' })
    expect(env.LLM_PROVIDER).toBe('mock')
  })
})
