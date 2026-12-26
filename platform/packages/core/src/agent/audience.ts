import { stripAccents } from '@vox/shared'

/**
 * Who the unit's courses are for. The unit teaches adults, takes someone from 15 only in some cases
 * (the consultant decides at the visit) and has no course for children or younger teenagers. The
 * rule is part of every prompt (audienceRule). When a message is about age, a hint brings the rule
 * to the front (audienceHint) and the answer does not depend on the knowledge base. Once the agent
 * has said there is no class for that age, the invitation to the parent was made and no nudge
 * repeats it (declinesAge).
 */

/** Youngest age the unit may take, case by case */
export const MIN_STUDENT_AGE = 15
const ADULT_AGE = 18
/** Below this nobody is looking for a course: "um ano", "2 anos" are lengths of time */
const YOUNGEST_MENTION = 3

export interface AudienceTopic {
  /** Age stated for whoever would take the course, when under 18 */
  age: number | null
  /** The one writing is that person ("tenho 16 anos") */
  self: boolean
  /** The customer asks which ages the unit takes */
  asksAge: boolean
}

const fold = (s: string) => stripAccents(s).toLowerCase()

const WORDS: Record<string, number> = {
  tres: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
  onze: 11,
  doze: 12,
  treze: 13,
  quatorze: 14,
  catorze: 14,
  quinze: 15,
  dezesseis: 16,
  dezessete: 17,
}
const NUM = `(\\d{1,2}|${Object.keys(WORDS).join('|')})`
const toAge = (s: string): number => WORDS[s] ?? Number(s)
const isMinor = (n: number) => n >= YOUNGEST_MENTION && n < ADULT_AGE

const KIN =
  '(?:filh[oa]s?|filhinh[oa]s?|menin[oa]s?|garot[oa]s?|criancas?|adolescentes?|net[oa]s?|netinh[oa]s?|sobrinh[oa]s?|entead[oa]s?|afilhad[oa]s?|irmao|irmaos|irma|irmas|alun[oa]s?|jovem|jovens)'
/** Someone other than the writer is being talked about */
const SOMEONE = new RegExp(`\\b(?:${KIN}|pessoas?|alguem|menor(?:es)?|el[ea]s?)\\b`)
const AGE = new RegExp(`\\b${NUM}\\s*(?:anos?|aninhos?)\\b`, 'g')
// "tenho 16 anos": the age is the writer's own
const OWN_BEFORE = /\btenho\s+(?:so\s+|apenas\s+)?$/
// "minha filha de 14", "meu filho tem 9": the age with no "anos", only where the clause ends there
const KIN_AGE = new RegExp(
  `\\b${KIN}\\b[^.!?\\d]{0,20}\\b(?:de|com|tem)\\s+(\\d{1,2})(?=\\s*(?:[.,!?;]|e\\b|$))`,
  'g',
)
// "há 10 anos", "por 5 anos", "em 2 anos": a length of time, not an age
const SPAN_BEFORE =
  /\b(?:ha|faz|fazem|por|durante|em|apos|daqui a|dentro de|depois de|mais de|nos ultimos|a cada)\s+(?:uns\s+|quase\s+|cerca de\s+)?$/
const SPAN_AFTER =
  /^\s*(?:atras\b|que\b|(?:pra|para) ca\b|de\s+(?:experiencia|empresa|carreira|casad|casamento|profissao|mercado|trabalho|atuacao|formad|estrada|servico|igreja|ministerio|contribuicao|curso|aula|contrato|namoro|uniao))/
const AGENT_ASKED_AGE = /\b(?:idade|quantos anos)\b/
const ASKS_AGE =
  /\b(?:idades?|faixa etaria|a partir de (?:quantos anos|que idade|qual idade)|com quantos anos|infantil|kids|teens)\b|\b(?:aceitam?|atendem?|tem|temos|podem?|servem?|funciona)\b[^.!?]{0,40}\b(?:criancas?|adolescentes?|menor(?:es)? de idade)\b/

/** Ages written as ages ("14 anos", "quatorze aninhos"), leaving out lengths of time. */
function statedAges(text: string): Array<{ age: number; own: boolean }> {
  const ages: Array<{ age: number; own: boolean }> = []
  for (const m of text.matchAll(AGE)) {
    const at = m.index ?? 0
    const before = text.slice(0, at)
    if (SPAN_BEFORE.test(before) || SPAN_AFTER.test(text.slice(at + m[0].length))) continue
    ages.push({ age: toAge(m[1]!), own: OWN_BEFORE.test(before) })
  }
  return ages
}

/** The age in a short answer to "com qual idade?": "14", "ela tem 14", "uns doze". */
function answeredAge(text: string): number | null {
  if (text.length > 30) return null
  const found = [...text.matchAll(new RegExp(`\\b${NUM}\\b`, 'g'))].map((m) => toAge(m[1]!))
  return found.length === 1 ? found[0]! : null
}

/**
 * What the customer's message says about the age of whoever would take the course: a question about
 * the ages the unit takes, or an age under 18. Null when the message is about neither.
 */
export function audienceTopic(text: string, lastAgentText?: string | null): AudienceTopic | null {
  const t = fold(text).replace(/\s+/g, ' ').trim()
  const asksAge = ASKS_AGE.test(t)
  const asked = lastAgentText ? fold(lastAgentText) : ''
  const agentAskedAge = asked.includes('?') && AGENT_ASKED_AGE.test(asked)

  const stated = statedAges(t)
  const ownAge = stated.find((a) => a.own)?.age ?? null
  // an age with no one else in the sentence counts only as the answer to "com qual idade?"
  const aboutSomeone = SOMEONE.test(t) || agentAskedAge
  const others = [
    ...(aboutSomeone ? stated.filter((a) => !a.own).map((a) => a.age) : []),
    ...[...t.matchAll(KIN_AGE)].map((m) => Number(m[1])),
  ].filter(isMinor)
  const answered = agentAskedAge && !others.length && ownAge === null ? answeredAge(t) : null

  let age: number | null = null
  let self = false
  if (others.length) age = Math.min(...others)
  else if (ownAge !== null && isMinor(ownAge)) {
    age = ownAge
    self = true
  } else if (answered !== null && isMinor(answered)) age = answered

  return asksAge || age !== null ? { age, self, asksAge } : null
}

/** Injected into the system prompt with the mode rules, so it applies to every prompt version. */
export function audienceRule(mode: 'sdr' | 'closer', visitLabel: string): string {
  const min = MIN_STUDENT_AGE
  return [
    `- PÚBLICO DOS CURSOS: os cursos desta unidade são para adultos. A partir de ${min} anos a unidade aceita em alguns casos, avaliados pelo consultor. Para crianças e adolescentes com menos de ${min} anos a unidade não tem curso no momento. Vale mesmo que o <sales_brain> ou o <catalog> citem Kids, Teens ou curso para menores.`,
    'Se perguntarem a idade mínima ou a faixa etária, responda isso direto, sem dizer que vai confirmar com a equipe.',
    `Se o curso for para alguém com menos de ${min} anos: diga com carinho e com clareza que hoje a unidade não tem turma para essa idade. Não convide a criança ou o adolescente para a visita, não ofereça horário, não prometa turma e não crie tarefa para a equipe confirmar. Na mesma resposta, convide uma única vez quem está escrevendo: a VOX recomenda muito que pais e responsáveis desenvolvam a própria comunicação, porque lidar com filhos hoje pede muita persuasão (uma frase, com as suas palavras), e pergunte se faz sentido para ela mesma. Se ela se interessar, siga o atendimento normal com ela como aluna. Se não quiser, agradeça em uma frase, deixe a porta aberta e não insista: não é objeção a contornar.`,
    'Se disserem que é para um filho ou outra criança sem dizer a idade, pergunte a idade antes de qualquer convite.',
    mode === 'sdr'
      ? `De ${min} a 17 anos: diga que os cursos são de adultos e que a unidade avalia caso a caso, e convide o responsável para vir junto à ${visitLabel}. Não prometa a vaga.`
      : `De ${min} a 17 anos: diga que os cursos são de adultos e que a unidade avalia caso a caso, e convide para a ${visitLabel} com o responsável junto. Não prometa a vaga e não envie link de pagamento antes dessa avaliação: se quiserem matricular sem a visita, use a ação handoff.`,
  ].join(' ')
}

/**
 * For the turn whose message is about age. The wording leaves room for a number that turns out not
 * to be the student's age: the rule applies only if it is.
 */
export function audienceHint(topic: AudienceTopic, visitLabel: string): string {
  const head = 'PÚBLICO (prioridade nesta mensagem):'
  if (topic.age === null)
    return `${head} se a pessoa está perguntando sobre idade ou faixa etária, responda direto com a regra "PÚBLICO DOS CURSOS" (adultos; a partir de ${MIN_STUDENT_AGE} anos em alguns casos, avaliados pelo consultor; sem curso para menores de ${MIN_STUDENT_AGE} no momento), sem dizer que vai confirmar com a equipe. Se ainda não souber para quem é o curso, a pergunta da mensagem é essa.`
  if (topic.age >= MIN_STUDENT_AGE)
    return `${head} a mensagem fala de alguém com ${topic.age} anos. Se essa é a idade de quem faria o curso, siga a regra "PÚBLICO DOS CURSOS" para ${MIN_STUDENT_AGE} a 17 anos: os cursos são de adultos, a unidade avalia caso a caso e o responsável vem junto à ${visitLabel}. Não prometa a vaga.`
  const next = topic.self
    ? 'Quem escreve é a própria criança ou adolescente: não faça convite nem pergunta; diga que, se um responsável quiser conhecer os cursos para adultos, é só chamar.'
    : 'Depois, na mesma resposta, faça uma única vez o convite para quem escreve desenvolver a própria comunicação, perguntando se faz sentido para ela.'
  return `${head} a mensagem fala de alguém com ${topic.age} anos. Se essa é a idade de quem faria o curso, siga a regra "PÚBLICO DOS CURSOS": diga que hoje a unidade não tem turma para essa idade e não ofereça horário de visita nesta mensagem. ${next} Esta instrução vale mais do que as de descoberta e de convite desta mensagem.`
}

const DECLINES =
  /\bnao (?:tem|temos|ha|existe|existem|oferece|oferecemos|trabalha|trabalhamos|atende|atendemos)\b[^.!?]{0,25}\b(?:turmas?|cursos?|aulas?|programas?|opcao|opcoes|modalidades?)\b[^.!?]{0,40}\b(?:idade|criancas?|adolescentes?|menor(?:es)?|\d{1,2} anos|faixa etaria)\b|\bnao (?:atende|atendemos|aceita|aceitamos|trabalha com|trabalhamos com)\b[^.!?]{0,20}\b(?:criancas?|adolescentes?|menores)\b/

/** Whether one of our messages tells the person the unit has no class for that age. */
export function declinesAge(text: string): boolean {
  return DECLINES.test(fold(text).replace(/\s+/g, ' '))
}

/** For the follow-up composer: the same audience, in the words of a touch after a silence. */
export const FOLLOWUP_AUDIENCE = `Público: os cursos da unidade são para adultos (a partir de ${MIN_STUDENT_AGE} anos só em alguns casos, avaliados na visita). Se a conversa era sobre curso para criança ou adolescente com menos de ${MIN_STUDENT_AGE} anos, não convide essa criança, não fale em turma para ela e não escreva nada para ela: fale com quem escreveu, sobre a comunicação dela mesma.`
