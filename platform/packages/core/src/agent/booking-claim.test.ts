import { describe, expect, it } from 'vitest'
import {
  bookingQuestion,
  claimsBooking,
  promisesReturn,
  resolveClaimedSlot,
} from './booking-claim.js'

// America/Cuiaba is UTC-4. "Now" is Monday 21/12 12:12 local.
const tz = 'America/Cuiaba'
const now = new Date('2026-12-21T16:12:00Z')
const slot = (iso: string) => ({ start: new Date(iso), end: new Date(new Date(iso).getTime() + 20 * 60000) })
const today1400 = slot('2026-12-21T18:00:00Z')
const today1520 = slot('2026-12-21T19:20:00Z')
const tomorrow1400 = slot('2026-12-22T18:00:00Z')
const slots = [today1400, today1520, tomorrow1400]

describe('claimsBooking', () => {
  it('sees a booking stated as done', () => {
    for (const reply of [
      'Perfeito, Lucas! Deixei reservado hoje às 14:00 pra você 😊',
      'Imagina, Lucas! Te espero hoje às 14:00, é só dizer seu nome na recepção',
      'Prontinho, agendei sua visita pra amanhã às 10h!',
      'Sua visita está confirmada para terça 22/12 às 14:00.',
      'Já deixei seu nome na recepção, tá marcado pras 15h20 😊',
    ])
      expect(claimsBooking(reply), reply).toBe(true)
  })
  it('does not take an offer or a question for a booking', () => {
    for (const reply of [
      'Posso te reservar hoje às 14:00 ou às 15:20?',
      'Qual horário fica melhor pra você, 14:00 ou 15:20?',
      'Sua visita ainda não está agendada. Prefere 14:00 ou 15:20?',
      'A visita dura uns 20 minutinhos e te mostra as técnicas na prática.',
      'Perfeito! Te espero por aqui então 😊',
    ])
      expect(claimsBooking(reply), reply).toBe(false)
  })
})

describe('resolveClaimedSlot', () => {
  it('finds the slot a reply names, using the day it mentions', () => {
    expect(resolveClaimedSlot('Deixei reservado hoje às 14:00 pra você 😊', slots, tz, now)).toBe(today1400)
    expect(resolveClaimedSlot('Agendei pra amanhã às 14h!', slots, tz, now)).toBe(tomorrow1400)
    expect(resolveClaimedSlot('Está confirmado para 22/12 às 14:00.', slots, tz, now)).toBe(tomorrow1400)
    expect(resolveClaimedSlot('Marquei na terça às 14:00.', slots, tz, now)).toBe(tomorrow1400)
    expect(resolveClaimedSlot('Deixei reservado às 15:20!', slots, tz, now)).toBe(today1520)
  })
  it('gives up when the reply could mean more than one slot or none', () => {
    expect(resolveClaimedSlot('Deixei reservado às 14:00!', slots, tz, now)).toBeNull()
    expect(resolveClaimedSlot('Reservei hoje às 14:00 ou às 15:20, como preferir', slots, tz, now)).toBeNull()
    expect(resolveClaimedSlot('Deixei reservado hoje às 17:00!', slots, tz, now)).toBeNull()
    expect(resolveClaimedSlot('Deixei reservado hoje às 14:00!', [], tz, now)).toBeNull()
  })
})

describe('bookingQuestion', () => {
  it('asks with the real slots instead of claiming', () => {
    expect(bookingQuestion(slots, tz)).toBe(
      'Pra eu confirmar certinho aqui no sistema: qual horário fica melhor pra você, segunda-feira 21/12 às 14:00 ou segunda-feira 21/12 às 15:20?',
    )
    expect(bookingQuestion([today1400], tz)).toContain('posso reservar segunda-feira 21/12 às 14:00')
    expect(bookingQuestion([], tz)).toContain('já te retorno')
  })
})

describe('promisesReturn', () => {
  it('sees a promise to come back with an answer', () => {
    for (const reply of [
      'Noite de segunda, então! Vou ver com a equipe o horário certinho e te retorno por aqui antes de marcar.',
      'Ainda não está marcado, vou confirmar o horário com a equipe e te retorno por aqui.',
      'Deixa eu confirmar esse horário aqui no sistema e já te retorno 😊',
      'Vou verificar com um consultor e te aviso.',
      'Vou consultar a disponibilidade com a equipe.',
      'Retornamos em breve com a resposta!',
      'Quando tiver o horário de segunda, te chamo aqui pra você me dizer se fica bom.',
      'O próximo passo é meu: te mando por aqui o horário de segunda assim que a equipe retornar.',
      'Combinado! A próxima mensagem sobre a visita é minha, com o horário de segunda.',
    ])
      expect(promisesReturn(reply), reply).toBe(true)
  })

  it('does not take an ordinary reply for one', () => {
    for (const reply of [
      'Tenho segunda às 18:00 ou terça às 19:00. Qual fica melhor pra você?',
      'Nossa equipe vai te receber na recepção, é só dizer seu nome 😊',
      'Você pode confirmar com a sua esposa e me falar, sem pressa.',
      'Quando você retorna de viagem?',
      'Um consultor vai continuar o atendimento por aqui.',
      'Qualquer dúvida, é só me chamar aqui 😊',
      'A próxima turma começa em janeiro. Quer conhecer a escola antes?',
    ])
      expect(promisesReturn(reply), reply).toBe(false)
  })
})

describe('resolveClaimedSlot (day is binding)', () => {
  it('never books the same time on a different day than the reply says', () => {
    const tz = 'America/Cuiaba'
    const now = new Date('2026-12-21T16:12:00Z')
    const today1520 = { start: new Date('2026-12-21T19:20:00Z'), end: new Date('2026-12-21T19:40:00Z') }
    expect(resolveClaimedSlot('Agendei pra amanhã às 15:20!', [today1520], tz, now)).toBeNull()
    expect(resolveClaimedSlot('Marquei na quarta às 15:20.', [today1520], tz, now)).toBeNull()
    expect(resolveClaimedSlot('Confirmado para 23/12 às 15:20, te espero!', [today1520], tz, now)).toBeNull()
  })
})
