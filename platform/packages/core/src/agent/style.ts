import { stripAccents } from '@vox/shared'
import type { MemorySnapshot } from './types.js'

/**
 * How a reply reads on WhatsApp: short, and never opening twice the same way. The prompt asks for
 * it (styleHint); the one repetition that gives an automated reply away, the same opening sentence
 * again, is also removed from the reply (dropRepeatedOpener).
 */

/** Length the agent aims at in an ordinary turn. The configured maximum stays the hard limit. */
export const REGULAR_REPLY_CHARS = 240

export function replyTarget(maxReplyChars: number): number {
  return Math.min(maxReplyChars, REGULAR_REPLY_CHARS)
}

/** Good salespeople listen more than they talk: nobody gets a lesson they did not ask for. */
export const NO_UNASKED_TIPS =
  'Escute mais do que fala: nada de dica de oratória, exercício ou conselho que a pessoa não pediu. Só quando ela pedir uma dica, e aí uma só, em uma frase.'

type Recent = MemorySnapshot['recent']

const SENTENCE_END = /(?<=[.!?…])\s+|\n+/

const agentTexts = (recent: Recent, last: number): string[] =>
  recent
    .filter((m) => m.direction === 'outbound' && m.authorType === 'agent')
    .slice(-last)
    .map((m) => m.text)

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A sentence as compared: no accents, punctuation or customer's name. */
function phrase(sentence: string, firstName?: string | null): string {
  let out = stripAccents(sentence)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
  const name = firstName?.trim().split(/\s+/)[0]
  if (name)
    out = out.replace(new RegExp(`\\b${escapeRe(stripAccents(name).toLowerCase())}\\b`, 'g'), ' ')
  return out.replace(/\s+/g, ' ').trim()
}

/** How the agent's latest messages began (short openings only: a long first sentence is content). */
function recentOpeners(recent: Recent): string[] {
  const openers = agentTexts(recent, 4)
    .map((t) => t.trim().split(SENTENCE_END)[0]?.trim() ?? '')
    .filter((s) => s.length >= 2 && s.length <= 70)
  return [...new Set(openers)]
}

function usedName(recent: Recent, firstName: string): boolean {
  const name = phrase(firstName)
  return Boolean(name) && agentTexts(recent, 2).some((t) => ` ${phrase(t)} `.includes(` ${name} `))
}

/** Goes into the system prompt of every reply, with what this conversation already used. */
export function styleHint(input: {
  recent: Recent
  firstName?: string | null
  /** Length of an ordinary message */
  target: number
  /** Configured maximum */
  max: number
  closer: boolean
  /** The reply goes out as two messages when it has two parts */
  twoMessages?: boolean
  /** This reply presents the courses side by side: it may have up to this many characters */
  longer?: number
  /** The visit is booked: the reply answers what was said and does not open a new question */
  settled?: boolean
}): string {
  const turn = input.settled
    ? 'responda o que a pessoa disse'
    : 'responda o que a pessoa disse e faça a próxima pergunta'
  const parts = [
    `ESTILO WHATSAPP (obrigatório): escreva como uma pessoa digitando no WhatsApp, não como um texto pronto. Quanto mais curto, melhor: 1 ou 2 frases curtas na maioria das mensagens, 3 no máximo, até ${input.target} caracteres. Uma ideia por mensagem: ${turn}. Não recapitule o que ela acabou de contar, não explique o que não foi perguntado e não junte acolhimento, explicação, convite e pergunta na mesma mensagem. ${NO_UNASKED_TIPS} A maioria das mensagens começa direto no assunto, sem frase de abertura ("Que bom!", "Entendi!", "Que legal!"): a alegria aparece nas palavras que você escolhe, não em uma abertura repetida.`,
  ]
  if (input.closer && input.max > input.target)
    parts.push(
      `Só a mensagem em que você apresenta o curso com o investimento pode ser maior, até ${input.max} caracteres, em parágrafos curtos e sem abertura comemorativa.`,
    )
  if (input.longer)
    parts.push(
      `Exceção nesta mensagem: a apresentação das modalidades pode ter até ${input.longer} caracteres, um bloco curto por modalidade; a frase de acolhimento e a pergunta final continuam curtas.`,
    )
  if (input.twoMessages)
    parts.push(
      'Quando a resposta tiver duas partes (o que você responde e a pergunta que vem depois), separe as duas com uma linha em branco: cada parte chega como uma mensagem, como quem digita, envia e continua. Nunca mais de duas partes, e nenhuma linha em branco em uma resposta de uma frase só.',
    )
  const openers = recentOpeners(input.recent)
  if (openers.length)
    parts.push(
      `Suas últimas mensagens começaram assim: ${openers.map((o) => `"${o}"`).join(' | ')}. Comece esta de outro jeito e não repita nenhuma frase de acolhimento ou de agradecimento que você já usou nesta conversa.`,
    )
  const name = input.firstName?.trim()
  if (name)
    parts.push(
      usedName(input.recent, name)
        ? 'Você usou o nome da pessoa nas últimas mensagens: nesta, não use.'
        : 'Use o nome da pessoa só de vez em quando, nunca em mensagens seguidas.',
    )
  return parts.join(' ')
}

const OPENER = /^\s*([^.!?…\n]{2,90}[.!?…]+)\s+(?=\S)/

/**
 * Removes the reply's first sentence when the agent already said it in this conversation ("Obrigado
 * pela sinceridade, Ana." twice). A question, a figure or a plain yes/no is content and stays.
 */
export function dropRepeatedOpener(
  reply: string,
  recent: Recent,
  firstName?: string | null,
): string {
  const m = OPENER.exec(reply)
  if (!m) return reply
  const opener = m[1]!
  const rest = reply.slice(m[0].length)
  if (/[?\d]/.test(opener) || rest.trim().length < 30) return reply
  const key = phrase(opener, firstName)
  const words = key.split(' ').filter(Boolean).length
  if (!words || /^(sim|nao)\b/.test(key)) return reply
  const said = agentTexts(recent, 6)
    .flatMap((t) => t.split(SENTENCE_END))
    .map((s) => phrase(s, firstName))
    .filter(Boolean)
  const within = (a: string, b: string) => ` ${a} `.includes(` ${b} `)
  const repeated = said.some(
    (p) =>
      p === key || (words >= 3 && within(p, key)) || (p.split(' ').length >= 3 && within(key, p)),
  )
  return repeated ? rest.charAt(0).toUpperCase() + rest.slice(1) : reply
}
