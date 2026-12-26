import { describe, expect, it } from 'vitest'
import {
  FOLLOWUP_AUDIENCE,
  MIN_STUDENT_AGE,
  audienceHint,
  audienceRule,
  audienceTopic,
  declinesAge,
} from './audience.js'
import { closerModeRules } from './enrollment.js'
import { sdrModeRules } from './orchestrator.js'

describe('audienceTopic', () => {
  it('reads the age of whoever the course is for', () => {
    expect(audienceTopic('Seria p menina de 14 anos')).toEqual({
      age: 14,
      self: false,
      asksAge: false,
    })
    expect(audienceTopic('É para o meu filho, ele tem 9 anos')?.age).toBe(9)
    expect(audienceTopic('minha filha de 12, ela é muito tímida')?.age).toBe(12)
    expect(audienceTopic('Tenho uma sobrinha de quatorze anos')?.age).toBe(14)
    expect(audienceTopic('pra minha filha de 16 anos')?.age).toBe(16)
    // the youngest one decides
    expect(audienceTopic('tenho dois filhos, de 10 anos e de 17 anos')?.age).toBe(10)
    // an adult son or daughter is a student like any other
    expect(audienceTopic('é para o meu filho de 25 anos')).toBeNull()
  })

  it('tells when the one writing is the minor', () => {
    expect(audienceTopic('Oi, tenho 16 anos e queria fazer o curso')).toEqual({
      age: 16,
      self: true,
      asksAge: false,
    })
    expect(audienceTopic('tenho 13 anos')?.self).toBe(true)
    expect(audienceTopic('tenho 42 anos e muita vergonha de falar')).toBeNull()
  })

  it('reads a short answer to the agent asking the age', () => {
    const asked = 'Seria pra você ou pra alguém da família, e com qual idade? 😊'
    expect(audienceTopic('14', asked)?.age).toBe(14)
    expect(audienceTopic('ela tem doze', asked)?.age).toBe(12)
    expect(audienceTopic('8 aninhos', asked)?.age).toBe(8)
    expect(audienceTopic('pra mim mesmo, 35', asked)).toBeNull()
    // the same number with no question before it is not an age
    expect(audienceTopic('14')).toBeNull()
    expect(audienceTopic('14', 'Fica melhor às 10:00 ou às 14:00?')).toBeNull()
  })

  it('does not take a length of time for an age', () => {
    expect(audienceTopic('minha filha faz teatro há 5 anos')).toBeNull()
    expect(audienceTopic('meu filho trabalha comigo, tenho 12 anos de empresa')).toBeNull()
    expect(audienceTopic('dou aula para crianças faz 10 anos')).toBeNull()
    expect(audienceTopic('quero falar melhor com meus filhos')).toBeNull()
    expect(audienceTopic('trabalho com vendas há 15 anos')).toBeNull()
  })

  it('notices a question about the ages the unit takes', () => {
    expect(audienceTopic('Qual e a idades')).toEqual({ age: null, self: false, asksAge: true })
    expect(audienceTopic('Vocês têm curso para criança?')?.asksAge).toBe(true)
    expect(audienceTopic('atende adolescentes?')?.asksAge).toBe(true)
    expect(audienceTopic('a partir de quantos anos pode fazer?')?.asksAge).toBe(true)
    expect(audienceTopic('quanto custa o curso?')).toBeNull()
    // children in the sentence, with nothing asked about them
    expect(audienceTopic('não tenho tempo por causa das crianças')).toBeNull()
    expect(audienceTopic('meu tempo é curto, cuido de duas crianças')).toBeNull()
  })
})

describe('audienceRule', () => {
  it('states who the courses are for, in both modes', () => {
    for (const mode of ['sdr', 'closer'] as const) {
      const rule = audienceRule(mode, 'visita presencial')
      expect(rule).toContain('são para adultos')
      expect(rule).toContain(`menos de ${MIN_STUDENT_AGE} anos a unidade não tem curso no momento`)
      expect(rule).toContain('lidar com filhos hoje pede muita persuasão')
      expect(rule).toContain('sem dizer que vai confirmar com a equipe')
      expect(rule).toContain('não é objeção a contornar')
      expect(rule).toContain(`De ${MIN_STUDENT_AGE} a 17 anos`)
    }
    expect(audienceRule('sdr', 'visita presencial')).not.toContain('link de pagamento')
    expect(audienceRule('closer', 'visita presencial')).toContain('não envie link de pagamento')
  })

  it('is part of the rules of both agents', () => {
    expect(sdrModeRules('visita presencial na unidade')).toContain('PÚBLICO DOS CURSOS')
    const closer = closerModeRules('visita presencial na unidade', 'Academy')
    expect(closer).toContain('PÚBLICO DOS CURSOS')
    expect(closer).not.toContain('a matrícula é feita por ele')
  })

  it('reaches the follow-up composer too', () => {
    expect(FOLLOWUP_AUDIENCE).toContain('são para adultos')
    expect(FOLLOWUP_AUDIENCE).toContain('não convide essa criança')
  })
})

describe('audienceHint', () => {
  it('declines the class and invites the parent once when the student is under the age', () => {
    const hint = audienceHint({ age: 14, self: false, asksAge: false }, 'visita presencial')
    expect(hint).toContain('alguém com 14 anos')
    expect(hint).toContain('não tem turma para essa idade')
    expect(hint).toContain('não ofereça horário de visita')
    expect(hint).toContain('desenvolver a própria comunicação')
  })

  it('sends a teenager from the minimum age to the visit with a parent', () => {
    const hint = audienceHint({ age: 16, self: false, asksAge: false }, 'visita presencial')
    expect(hint).toContain('alguém com 16 anos')
    expect(hint).toContain('avalia caso a caso')
    expect(hint).toContain('o responsável vem junto à visita presencial')
    expect(hint).not.toContain('não tem turma')
  })

  it('makes no invitation to a child who writes for themself', () => {
    const hint = audienceHint({ age: 13, self: true, asksAge: false }, 'visita presencial')
    expect(hint).toContain('não faça convite nem pergunta')
    expect(hint).not.toContain('desenvolver a própria comunicação')
  })

  it('answers a question about ages straight from the rule', () => {
    const hint = audienceHint({ age: null, self: false, asksAge: true }, 'visita presencial')
    expect(hint).toContain('sem dizer que vai confirmar com a equipe')
    expect(hint).toContain(`a partir de ${MIN_STUDENT_AGE} anos em alguns casos`)
  })
})

describe('declinesAge', () => {
  it('recognizes our own "no class for that age"', () => {
    expect(declinesAge('Hoje a unidade não tem turma para essa idade.')).toBe(true)
    expect(declinesAge('No momento não temos curso para crianças e adolescentes 😊')).toBe(true)
    expect(declinesAge('Ainda não temos turma pra 14 anos, mas te conto uma coisa.')).toBe(true)
    expect(declinesAge('A gente não atende crianças por enquanto.')).toBe(true)
  })

  it('does not fire on other answers', () => {
    expect(declinesAge('Não tem limite de idade, os cursos são para adultos.')).toBe(false)
    expect(declinesAge('Não temos turma nesse horário, só à noite.')).toBe(false)
    expect(declinesAge('Fica melhor segunda às 10:00 ou às 15:00?')).toBe(false)
  })
})
