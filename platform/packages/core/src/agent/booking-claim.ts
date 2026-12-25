import { formatInZone } from '@vox/shared'
import type { AvailableSlot } from '../providers/calendar.js'

/**
 * The reply must never tell the customer a visit is booked when nothing was booked. The model
 * books through an action; when it writes "deixei reservado às 14:00" and the action is missing or
 * wrong, these helpers let the orchestrator either book the slot the reply names or replace the
 * claim with a question.
 */
const CLAIMS = [
  /\b(reservei|agendei|marquei|confirmei)\b/i,
  /\bdeixei\s+(?:\S+\s+){0,3}?(reservad|agendad|marcad|confirmad|garantid)/i,
  /(?<!n[ãa]o\s)\b(est[áa]|t[áa]|ficou)\s+(reservad|agendad|marcad|confirmad|garantid)/i,
  /\bagendamento\s+confirmado\b/i,
  /\bte\s+esper(o|amos)\b/i,
]
// 14:00, 14h, 14h30: an hour followed by ":" or "h", so "20 minutos" and "21/12" do not count
const TIME = /\b([01]?\d|2[0-3])(?::|h)([0-5]\d)?\b/g
const SLOT_LABEL = "EEEE dd/MM 'às' HH:mm"

function timesIn(reply: string): Set<string> {
  const times = new Set<string>()
  for (const m of reply.matchAll(TIME)) times.add(`${m[1]!.padStart(2, '0')}:${m[2] ?? '00'}`)
  return times
}

/** Whether the reply states, as a done thing, that a visit is booked for a given time. */
export function claimsBooking(reply: string): boolean {
  return CLAIMS.some((re) => re.test(reply)) && timesIn(reply).size > 0
}

/**
 * The one offered slot the reply refers to, or null when it names none or could mean more than
 * one. The day comes from "hoje", "amanhã", a dd/MM date or a weekday name in the reply.
 */
export function resolveClaimedSlot(
  reply: string,
  slots: AvailableSlot[],
  timezone: string,
  now = new Date(),
): AvailableSlot | null {
  const times = timesIn(reply)
  const text = reply.toLowerCase()
  const day = (d: Date) => formatInZone(d, timezone, 'yyyy-MM-dd')
  let candidates = slots.filter((s) => times.has(formatInZone(s.start, timezone, 'HH:mm')))
  // a day named in the reply is binding: a slot at the same time on another day is not a match
  if (/\bamanh[ãa](?![a-zà-ú])/.test(text)) {
    const tomorrow = day(new Date(now.getTime() + 864e5))
    candidates = candidates.filter((s) => day(s.start) === tomorrow)
  } else if (/\bhoje\b/.test(text)) {
    candidates = candidates.filter((s) => day(s.start) === day(now))
  }
  if (/\b\d{1,2}\/\d{1,2}\b/.test(text))
    candidates = candidates.filter((s) => text.includes(formatInZone(s.start, timezone, 'dd/MM')))
  if (/\b(segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo)/.test(text))
    candidates = candidates.filter((s) =>
      text.includes(formatInZone(s.start, timezone, 'EEEE').toLowerCase().split('-')[0]!),
    )
  return candidates.length === 1 ? candidates[0]! : null
}

// "vou confirmar com a equipe e te retorno": nobody was asked to find out, so nobody comes back
const RETURN_PROMISES = [
  /\b(?:te|lhe)\s+retorn(?:o|amos|arei|aremos)\b/i,
  /\bretorn(?:o|amos|arei|aremos)\s+(?:por\s+aqui|em\s+breve|em\s+seguida|assim\s+que)\b/i,
  /\bvou\s+(?:confirmar|verificar|ver|checar|consultar|conferir)\s+(?:\S+\s+){0,5}?com\s+(?:a\s+equipe|o\s+time|(?:o|a|um|uma|nosso|nossa)\s+consultora?)\b/i,
  /\b(?:te|lhe)\s+avis(?:o|amos|arei|aremos)\b/i,
  /\bvolto\s+a\s+(?:falar|te\s+chamar|entrar\s+em\s+contato)\b/i,
  // "te chamo aqui com o horário", "te mando por aqui o horário assim que a equipe retornar"
  /\b(?:te|lhe)\s+chamo\s+(?:por\s+)?aqui\b/i,
  /\b(?:te|lhe)\s+mando\s+(?:\S+\s+){0,3}?hor[áa]rio\b/i,
  /\bassim\s+que\s+(?:a\s+equipe|o\s+time)\b/i,
  // "a próxima mensagem sobre a visita é minha", "o próximo passo é meu"
  /\ba\s+pr[óo]xima\s+mensagem\b[^.!?]{0,40}?\s[ée]\s+minha\b/i,
  /\bo\s+pr[óo]ximo\s+passo\s+[ée]\s+meu\b/i,
]

/** The task the team gets when the agent promised to come back */
export const RETURN_PROMISED_TASK = 'A IA prometeu retorno ao lead: ler a conversa e responder'

/** Whether the reply promises to come back later with an answer: a promise the team has to keep. */
export function promisesReturn(reply: string): boolean {
  return RETURN_PROMISES.some((re) => re.test(reply))
}

/** What goes out instead of an unbacked "está reservado": a question that gets a real answer. */
export function bookingQuestion(slots: AvailableSlot[], timezone: string): string {
  const label = (s: AvailableSlot) => formatInZone(s.start, timezone, SLOT_LABEL)
  const [a, b] = slots
  if (a && b)
    return `Pra eu confirmar certinho aqui no sistema: qual horário fica melhor pra você, ${label(a)} ou ${label(b)}?`
  if (a) return `Pra eu confirmar certinho aqui no sistema: posso reservar ${label(a)} pra você?`
  return 'Deixa eu confirmar esse horário aqui no sistema e já te retorno 😊'
}
