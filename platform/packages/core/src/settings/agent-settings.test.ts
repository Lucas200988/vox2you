import { describe, expect, it } from 'vitest'
import { agentProfileKey } from './agent-settings.js'

describe('agentProfileKey', () => {
  it('turns an agent name into a stable key', () => {
    expect(agentProfileKey('Arthur')).toBe('arthur')
    expect(agentProfileKey('  João Vendas  ')).toBe('joao-vendas')
    expect(agentProfileKey('Arthur (matrículas) #2')).toBe('arthur-matriculas-2')
  })
  it('keeps the key short and without a trailing dash', () => {
    const key = agentProfileKey('Consultor de matrículas da unidade Cuiabá Centro')
    expect(key.length).toBeLessThanOrEqual(24)
    expect(key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  })
  it('never returns the key of the main agent or an empty one', () => {
    expect(agentProfileKey('Default')).toBe('')
    expect(agentProfileKey('!!!')).toBe('')
  })
})
