import { stripAccents } from '@vox/shared'
import { promisesReturn } from './booking-claim.js'
import type { MemorySnapshot } from './types.js'
import { withoutVisitConfirmation } from './visit-info.js'

/**
 * A conversation comes to rest: the visit is booked, the next step is the team's, or goodbye was
 * said, and the customer answers "ok", "combinado", "obrigada". A person does not write again after
 * that: at most the message gets a reaction. These helpers tell that moment apart from an "ok" that
 * answers a question, which still gets its reply.
 */

type Recent = Array<Pick<MemorySnapshot['recent'][number], 'id' | 'direction' | 'text'>>

/** Why nothing is pending on the customer's side */
export type Rest = 'booked' | 'awaiting_team' | 'goodbye'

const fold = (s: string) => stripAccents(s).toLowerCase()

const DAY =
  '(?:la|logo|mais|breve|ja|entao|amanha|hoje|segunda|terca|quarta|quinta|sexta|sabado|domingo)(?: feira)?'

// Whole phrases, not loose words: "pode ser" closes a conversation, "pode ser amanhã à tarde" does not
const ACKS = [
  'ok(?:ay|ey|s|k+)?',
  'blz',
  'beleza',
  'cert(?:o|inho)',
  'combinad[oa]',
  'combina',
  'fechad[oa]',
  'fechou',
  'perfeit[oa]',
  'otim[oa]',
  'show(?: de bola)?',
  'top',
  'joia',
  'legal',
  'bacana',
  'maravilh(?:a|os[oa])',
  'excelente',
  'entendi(?:do)?',
  'anotad[oa]',
  'ta(?: bom| otimo| certo| ok| joia)?',
  'esta (?:bom|otimo|certo)',
  'sim',
  'isso(?: mesmo| ai)?',
  'claro',
  'com certeza',
  'pode (?:ser|deixar)',
  'tranquil[oa]',
  '(?:muito |mto |muitissimo )?obrigad[oa](?: mesmo| viu| pela atencao| por tudo)?',
  'obg(?:d[oa]?)?',
  'brigad[oa]',
  'valeu',
  'vlw',
  'eu que agradeco',
  'agradec(?:o|id[oa])',
  'gratidao',
  'grat[oa]',
  `ate ${DAY}`,
  'nos vemos(?: la)?',
  'te vejo la',
  'estarei la',
  'tchau',
  'abracos?',
  'bjs?',
  'beijos?',
  'igualmente',
  '(?:pra|para|a) (?:voce|vc|vcs|voces|ti) tambem',
  '(?:voce|vc) tambem',
  'tambem',
  'feliz natal',
  'feliz ano novo',
  'boas festas',
  'bom (?:descanso|feriado|fim de semana|final de semana|trabalho)',
  'boa (?:semana|ceia)',
  'amem',
  'deus (?:te |lhe |os |vos )?abencoe',
  'tmj',
  '(?:de |por )?nada',
  'imagina',
  'disponha',
  'fico (?:no aguardo|aguardando|esperando)',
  'no aguardo',
  'aguardo',
  'aguardando',
  'k{2,}',
  '(?:rs)+',
  '(?:ha){2,}',
]
// "boa tarde, tudo bem" may be the start of something: these only ride along with a real
// acknowledgment
const GREETINGS = ['bom dia', 'boa tarde', 'boa noite', 'tudo (?:bem|certo|ok|joia)']

const ONLY_ACKS = new RegExp(`^(?:(?:${[...ACKS, ...GREETINGS].join('|')})(?: |$))+$`)
const HAS_ACK = new RegExp(`(?:^| )(?:${ACKS.join('|')})(?: |$)`)
// what holds an emoji together: variation selector, joiner, skin tone
const GLUE = '\\uFE0F|\\u200D|[\\u{1F3FB}-\\u{1F3FF}]'
const EMOJI = new RegExp(`\\p{Extended_Pictographic}|${GLUE}`, 'gu')
const FRIENDLY_EMOJI = new Set([
  ...'👍🙏❤♥😊☺🙂😀😃😄😁😉🥰😍😘🤗🤩🤝👏🙌👌💪🫶✅✨🎉🎄🎅💙💚💛🧡💜',
])
const EMOJI_GLUE = new RegExp(`^(?:\\s|${GLUE})$`, 'u')

/** The words of a message as compared: no accents, emojis or punctuation. */
function words(text: string): string {
  return fold(text)
    .replace(EMOJI, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Whether the message does nothing but acknowledge, thank or say goodbye ("ok", "combinado,
 * obrigada!", "até segunda 😊", "👍"). Anything with content of its own is not one.
 */
export function isClosingAck(text: string): boolean {
  const raw = text.trim()
  // a question is never a goodbye, however short
  if (!raw || raw.length > 80 || raw.includes('?')) return false
  const said = words(raw)
  if (!said) return [...raw].every((ch) => FRIENDLY_EMOJI.has(ch) || EMOJI_GLUE.test(ch))
  return ONLY_ACKS.test(said) && HAS_ACK.test(said)
}

const WARM =
  /obrigad|obg|brigad|valeu|vlw|agradec|grat|feliz|festas|abenco|igualmente|tambem|abrac|beij|bjs|amem/

/**
 * The reaction that stands in for a reply: a heart for thanks and good wishes, a thumbs-up for
 * "ok". An emoji on its own gets none, as nobody reacts to a 👍.
 */
export function ackReaction(text: string): string | null {
  const said = words(text)
  if (!said) return null
  return WARM.test(said) ? '❤️' : '👍'
}

// a question mark, or a request that reads as one ("me confirma se consegue chegar às 10h")
const ASKS = /\?|\bme\s+(?:confirma|avisa|diz|fala|conta|manda|passa|envia|informa)\b/
// the booking confirmation carries a map link, and its "?api=1" is not a question
const LINK = /(?:https?:\/\/|www\.)\S+/g

const GOODBYE = new RegExp(
  [
    `\\bate ${DAY}\\b`,
    '\\b(?:fico|estou|sigo) (?:por aqui|a disposicao)\\b',
    '\\bqualquer (?:coisa|duvida)[^.!]{0,40}\\b(?:chamar|chama|falar|avisar|aqui)\\b',
    '\\bfeliz natal\\b',
    '\\bfeliz ano novo\\b',
    '\\bboas festas\\b',
    '\\bbo(?:m|a) (?:descanso|noite|semana|ceia|feriado|fim de semana|final de semana)\\b',
    '\\bimagina\\b',
    '\\b(?:por|de) nada\\b',
    '\\bdisponha\\b',
    '\\bte esper(?:o|amos)\\b',
    '\\bnos vemos\\b',
  ].join('|'),
)

/** Whether one of our messages reads as a goodbye. */
export function saysGoodbye(text: string): boolean {
  return GOODBYE.test(fold(text).replace(/[-–—]+/g, ' '))
}

/** Whether one of our messages leaves the customer something to answer. */
function asksSomething(text: string): boolean {
  // the confirmation block informs (date, address, the unit's own notes): it asks nothing
  return ASKS.test(fold(withoutVisitConfirmation(text)).replace(LINK, ' '))
}

/**
 * Whether a reply leaves the customer waiting for us: it promises to come back and asks nothing.
 * No nudge follows such a reply (the team has the task); with a question in it, the customer still
 * owes an answer and the usual cadence applies.
 */
export function leavesCustomerWaiting(reply: string): boolean {
  return promisesReturn(reply) && !asksSomething(reply)
}

/**
 * Whether nothing is pending on the customer's side, and why. It looks at everything we wrote since
 * the customer last said something of substance (an earlier "ok" does not count, and a second half
 * of a reply that went out after the current message does): with a question in it, the customer's
 * "ok" is an answer and the conversation is not at rest.
 */
export function restOf(input: {
  recent: Recent
  /** The message being answered now */
  inboundId?: string | null
  hasAppointment: boolean
}): Rest | null {
  const { recent } = input
  const at = input.inboundId ? recent.findIndex((m) => m.id === input.inboundId) : -1
  let from = (at === -1 ? recent.length : at) - 1
  while (from >= 0) {
    const m = recent[from]!
    if (m.direction === 'inbound' && !isClosingAck(m.text)) break
    from--
  }
  const ours = recent.filter((m, i) => i > from && m.direction === 'outbound').map((m) => m.text)
  if (!ours.length) return null
  const turn = ours.join('\n')
  if (ours.some(asksSomething)) return null
  if (input.hasAppointment) return 'booked'
  if (promisesReturn(turn)) return 'awaiting_team'
  return saysGoodbye(ours[ours.length - 1]!) ? 'goodbye' : null
}

/** For the reply written while a visit is booked: answer what was said, and let the talk end. */
export function settledHint(visitLabel: string): string {
  return `CONVERSA RESOLVIDA: a ${visitLabel} desta pessoa já está marcada. Se ela só confirmar, comentar, agradecer ou se despedir, responda em UMA frase curta, sem pergunta no final e sem puxar assunto novo: nada de nova pergunta de descoberta, plano B ou outro horário, e não repita votos nem despedidas que você já mandou. Se ela fizer uma pergunta ou um pedido (remarcar, cancelar, endereço, valores, curso), responda a isso normalmente.`
}
