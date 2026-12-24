import type { AgentAction, OfferTier } from '@vox/shared'
import type { AgentCatalog, AgentCatalogProduct } from '../catalog/product-service.js'
import type { BudgetStep } from './budget.js'

/**
 * Closer mode (full-cycle seller): the rules that go into the prompt and the deterministic side of
 * an enrollment. The model decides WHEN the lead is ready and for which course; the amount and the
 * checkout link always come from the catalog offer, never from the model.
 */

export type PaymentLinkAction = Extract<AgentAction, { type: 'send_payment_link' }>
export type CatalogOffer = AgentCatalogProduct['offers'][number]
export type CatalogClass = AgentCatalogProduct['classes'][number]

export type EnrollmentResolution =
  | { ok: true; product: AgentCatalogProduct; offer: CatalogOffer; klass: CatalogClass | null; url: string; amount: number }
  | {
      ok: false
      /** product_not_found | no_offer | ambiguous_offer | no_link */
      code: 'product_not_found' | 'no_offer' | 'ambiguous_offer' | 'no_link'
      product?: AgentCatalogProduct
      offer?: CatalogOffer
    }

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

/** Only a real https checkout page may reach a customer: never a mock, local or plain-http address. */
export function isSafePaymentUrl(url: string | null | undefined): url is string {
  if (!url) return false
  try {
    const u = new URL(url.trim())
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.test') || host.endsWith('.localhost'))
      return false
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false
    return host.includes('.')
  } catch {
    return false
  }
}

/** What the lead pays: the promotional price when it is lower than the regular one. */
export function offerAmount(offer: Pick<CatalogOffer, 'listPrice' | 'promoPrice'>): number {
  return offer.promoPrice !== null && offer.promoPrice < offer.listPrice
    ? offer.promoPrice
    : offer.listPrice
}

/**
 * Product, offer and class an enrollment action points to, resolved against the live catalog.
 * `tierOf`: for a course with several price tables, the table the customer last heard.
 */
export function resolveEnrollment(
  catalog: AgentCatalog | null,
  action: Pick<PaymentLinkAction, 'productSlug' | 'offerName' | 'className'>,
  tierOf?: (productId: string) => OfferTier,
): EnrollmentResolution {
  const wanted = fold(action.productSlug)
  const product = (catalog ?? []).find((p) => fold(p.slug) === wanted || fold(p.name) === wanted)
  if (!product) return { ok: false, code: 'product_not_found' }
  if (!product.offers.length) return { ok: false, code: 'no_offer', product }
  let offer: CatalogOffer | undefined
  if (product.offers.length === 1) offer = product.offers[0]
  else if (action.offerName) {
    const name = fold(action.offerName)
    const matches = product.offers.filter((o) => fold(o.name) === name)
    const loose = matches.length
      ? matches
      : product.offers.filter((o) => fold(o.name).includes(name) || name.includes(fold(o.name)))
    if (loose.length === 1) offer = loose[0]
  }
  // several price tables and no offer named: the table the customer last heard
  if (!offer && tierOf) {
    const tier = tierOf(product.id)
    const inTier = product.offers.filter((o) => o.tier === tier)
    if (inTier.length === 1) offer = inTier[0]
  }
  // more than one condition and no clear choice: the system does not guess an amount
  if (!offer) return { ok: false, code: 'ambiguous_offer', product }
  if (!isSafePaymentUrl(offer.paymentUrl)) return { ok: false, code: 'no_link', product, offer }
  const klass = action.className
    ? (product.classes.find((c) => fold(c.name) === fold(action.className!)) ??
      product.classes.find((c) => fold(c.name).includes(fold(action.className!))) ??
      null)
    : null
  return { ok: true, product, offer, klass, url: offer.paymentUrl.trim(), amount: offerAmount(offer) }
}

const DEFAULT_PAYMENT_INSTRUCTIONS =
  'Assim que concluir, me manda o comprovante por aqui: nossa equipe confirma a sua vaga e já te passa os próximos passos.'

/** The block the system attaches to the reply once the lead decides to enroll. No LLM involved. */
export function paymentLinkText(input: {
  productName: string
  offerDisplay: string
  url: string
  className?: string | null
  instructions?: string | null
}): string {
  const header = [
    `*Matrícula VOX: ${input.productName}*`,
    input.className ? `Turma: ${input.className}` : '',
    `Investimento: ${input.offerDisplay}`,
  ]
    .filter(Boolean)
    .join('\n')
  return [
    header,
    `Link para garantir a sua vaga:\n${input.url}`,
    input.instructions?.trim() || DEFAULT_PAYMENT_INSTRUCTIONS,
  ].join('\n\n')
}

const LINK_CLAIMS = [
  /\b(segue|seguem|aqui est[áa]|a[íi] est[áa]|envio|mando)\b[^.?!\n]{0,40}\blink\b/i,
  /\b(te\s+|lhe\s+|j[áa]\s+)?(enviei|mandei|encaminhei)\b[^.?!\n]{0,40}\blink\b/i,
  /\b(acabei de|estou|t[ôo])\s+(enviar|mandar|enviando|mandando)\b[^.?!\n]{0,40}\blink\b/i,
  /\bvou\s+(te\s+|lhe\s+)?(enviar|mandar|passar|encaminhar)\b[^.?!\n]{0,40}\blink\b/i,
  /\blink\b[^.?!\n]{0,40}\b(abaixo|a seguir|aqui embaixo|logo aqui|na sequ[êe]ncia)\b/i,
]

/**
 * Whether the reply tells the customer a payment link is being sent. Questions ("posso te enviar o
 * link?") are offers, not claims.
 */
export function claimsPaymentLink(reply: string): boolean {
  return reply
    .split(/(?<=[.!?\n])/)
    .filter((sentence) => !sentence.trim().endsWith('?'))
    .some((sentence) => LINK_CLAIMS.some((re) => re.test(sentence)))
}

/** Catalog products the reply names (by name), to recover the course of a claimed link. */
export function productsNamedIn(reply: string, catalog: AgentCatalog | null): AgentCatalogProduct[] {
  const text = fold(reply)
  return (catalog ?? []).filter((p) => new RegExp(`\\b${escapeRe(fold(p.name))}\\b`).test(text))
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Said when the lead is ready and the system cannot attach a link: a person sends it. */
export const PAYMENT_LINK_BY_TEAM =
  'Que alegria ter você com a gente! Vou pedir para a nossa equipe gerar o seu link de pagamento e te enviar por aqui em instantes.'

/** Said when the reply promised a link and the course or the condition is not clear yet. */
export const PAYMENT_LINK_QUESTION =
  'Para eu te enviar o link certinho: me confirma qual curso e qual forma de pagamento você prefere?'

/** What changes from one attempt to the next when the lead resists enrolling. */
export function closerObjectionHint(attempt: number, limit: number): string {
  const n = Math.min(attempt, limit)
  const head = `OBJEÇÃO: esta é a sua tentativa ${n} de ${limit} de contornar. Quem resolve é você, com leveza e sem pressão; NÃO ofereça consultor humano por causa da objeção (o sistema transfere sozinho se a pessoa continuar resistindo depois da última tentativa).`
  const step =
    n >= limit
      ? 'Última tentativa: com sinceridade e leveza, reconheça o que a pessoa disse, diga que o "não" dela é tão bem-vindo quanto o "sim" e pergunte o que falta para ela se sentir segura em começar (a pergunta de 0 a 10 ajuda). Se fizer sentido, ofereça conhecer a escola pessoalmente antes de decidir. Use um argumento que ainda não usou.'
      : n === 1
        ? 'Primeira tentativa: acolha em poucas palavras e, se a pessoa perguntou algo junto (quantas aulas, como funciona), responda com o que está no <catalog> e em <knowledge>. Depois responda à objeção com o argumento do <sales_brain> para ela e defenda o valor: ligue o curso ao que a pessoa contou e cite um resultado ou uma prova verdadeira das "Provas" do <sales_brain> (o que a VOX entrega, o método prático, os números da rede). Se a objeção for o valor, não apresente outro valor nem outra condição nesta mensagem, a menos que uma instrução desta mensagem libere uma. Se o motivo real não estiver claro, descubra; senão, termine isolando a objeção ("tirando isso, o curso está aprovado pra você?").'
        : 'Mude o ângulo, não repita o argumento anterior: ligue o curso ao que a própria pessoa contou ("você mesmo comentou que…"), use um gatilho autorizado que ainda não usou e feche por troca ("se a gente resolver isso, você garante a sua vaga?"), só com condições que estão no <catalog>.'
  return `${head} ${step}`
}

/**
 * The customer made the budget the criterion: first the range, then what fits (agent/budget.ts).
 * Replaces the objection hint on those two turns.
 */
export function closerBudgetHint(step: BudgetStep): string {
  return step === 'ask'
    ? 'ORÇAMENTO PRIMEIRO: a pessoa colocou o orçamento como critério e ainda não disse quanto pretende investir. Isso não é objeção: não isole, não argumente, não justifique valor e não apresente curso nem valor nesta mensagem. Em uma mensagem curta, pergunte qual faixa de investimento ela tem em mente (no total ou por mês), dizendo que é para indicar a opção que cabe. É a única pergunta da mensagem.'
    : 'ORÇAMENTO: a pessoa está respondendo quanto pretende investir (ou já tinha dito). Isso não é objeção: não isole nem rebata. Se ela disse um valor ou uma faixa, indique a opção do <catalog> que cabe nele e resolve o que ela contou: curso, oferta ou parcelamento (compare com o total ou com a parcela, conforme ela falou), com o valor exato do catálogo, e termine pedindo a venda. Se mais de uma couber, indique só a que mais resolve o caso dela. Se nenhuma couber, diga com sinceridade qual é a opção mais acessível do catálogo e pergunte se dá para chegar nela. Se ela não quis ou não soube dizer, não pergunte de novo: apresente a opção mais acessível do catálogo que atende o caso dela. Se você ainda não sabe o que ela quer resolver, diga que existe opção nessa faixa e faça 1 pergunta de diagnóstico antes de indicar. Cite só valores do <catalog>: não repita o valor que a pessoa disse e nunca invente valor, desconto ou condição para caber.'
}

/** Injected into the system prompt via mode_hints, so it applies to every prompt version. */
export function closerModeRules(visitLabel: string, mainCourseName?: string | null): string {
  const main = mainCourseName ? `o curso principal, ${mainCourseName}` : 'o curso principal'
  return [
    '## MODO VENDEDOR COMPLETO (obrigatório)',
    `Você conduz a pessoa do primeiro contato até a matrícula paga, por aqui mesmo, uma pergunta por mensagem: conexão curta → convite para a ${visitLabel} presencial → se ela não aceitar, apresentação do curso por aqui → transição → fechamento → link de pagamento → pós-venda. Onde a Metodologia do <sales_brain> pedir mais perguntas de diagnóstico do que as regras abaixo permitem, valem as regras abaixo.`,
    '- Conexão curta: no máximo 3 perguntas de descoberta na conversa inteira, só para entender o que trouxe a pessoa, a situação dela e o que mais pesa. Não aprofunde (o que isso já custou, como seria o ideal): isso fica para a visita. Se a pessoa já chegar decidida, vá direto ao ponto. Se pedirem o valor logo de cara, acolha, diga que passa sim e apresente o curso certo com o investimento; uma pergunta antes disso só se ainda couber nas 3.',
    `- Visita primeiro: feita a conexão, convide para a ${visitLabel} presencial com 2 horários da lista de horários disponíveis, ligando o convite ao que a pessoa contou, e use a ação book_appointment quando ela escolher. Se ela recusar, adiar ou enrolar, não insista: apresente ${main}, por aqui (para quem é, como funciona e o que ela conquista) e siga a venda.`,
    '- Orçamento primeiro: se a pessoa disser que depende do orçamento, que precisa caber no bolso, pedir algo mais em conta ou achar caro, e você ainda não souber quanto ela pretende investir, pergunte a faixa de investimento (no total ou por mês) antes de indicar curso e valor. Com a resposta, indique a opção do <catalog> que cabe nela. Pergunte uma vez só e nunca invente valor ou condição para caber.',
    `- Indicação: indique UM curso do <catalog>, o que mais resolve o que a pessoa contou, e ligue 1 ou 2 pontos dele às dores dela, com as palavras dela. Na dúvida entre dois, indique ${main}. Só descreva o que está no <catalog> ou em <knowledge>: não invente aulas, carga horária, mentorias, certificado ou bônus.`,
    '- Investimento: valores, parcelas, condições, turmas, datas e vagas vêm EXCLUSIVAMENTE do <catalog>. Antes do valor, resuma em 1 frase o que a pessoa conquista. Diga "o investimento é…", nunca "o preço de tabela é…". Curso sem oferta cadastrada: não cite valor; diga que a equipe passa e use a ação handoff.',
    '- Peça a venda: sempre que apresentar o investimento, ou quando a pessoa mostrar que aprovou, termine com uma pergunta cuja resposta confirma a matrícula, de preferência com duas opções ("prefere garantir a sua vaga no pix ou no cartão?", "fica melhor a turma de terça ou a de sábado?"). Na mensagem do valor e do pedido da venda: sem emoji e sem brincadeira.',
    '- Gatilhos: use só os "Gatilhos de venda autorizados" do <sales_brain>, um por mensagem, quando fizer sentido. Vagas: só o número que aparece no <catalog> para a turma (nunca "últimas vagas"). Prazo: só a data que está no <catalog>, na oferta ou que a própria pessoa contou. Nunca invente prazo, reajuste, bônus ou campanha.',
    '- Desconto: a VOX é franquia e não trabalha com desconto; você não oferece nem promete nenhum por conta própria. O valor de partida é sempre o do <catalog>, com as condições que a própria oferta traz: sustente-o com o que a pessoa conquista. Uma condição diferente só existe quando uma instrução desta mensagem a liberar ("CONDIÇÃO LIBERADA" ou "CONDIÇÕES JÁ APRESENTADAS"): use exatamente aquele valor, do jeito indicado ali, e nunca cite valor menor por conta própria. Se a pessoa pedir uma condição que não está no <catalog> nem foi liberada, diga que vai consultar a coordenação e use a ação handoff (motivo: condição especial).',
    '- Matrícula: quando a pessoa disser que quer se matricular, escolher a forma de pagamento ou pedir o link, use a ação send_payment_link com o productSlug do curso (offerName se o curso tiver mais de uma oferta; className se ela escolheu a turma) e responda só com uma frase curta de comemoração. O sistema anexa o link, o valor e os próximos passos. NUNCA escreva link, chave pix ou dados bancários por conta própria, e nunca diga que enviou o link sem incluir essa ação na mesma resposta.',
    '- Depois do link: você não enxerga o pagamento. Nunca diga que o pagamento caiu ou que a vaga está confirmada. Se a pessoa avisar que pagou ou mandar o comprovante, agradeça, comemore e use a ação handoff (motivo: "pagamento informado: confirmar e dar boas-vindas"). Se ela tiver dificuldade com o link, ajude em 1 mensagem; se continuar, handoff.',
    '- Objeções (valor, tempo, "vou pensar", "ano que vem", decisor, confiança): contornar é trabalho SEU. Acolha em poucas palavras, sem repetir um acolhimento que já usou, isole ("tirando isso, está aprovado?"), responda com o argumento do <sales_brain> e peça a venda de novo. Nunca repita o mesmo argumento. Você tem até 3 tentativas; não ofereça consultor humano por causa de objeção (o sistema transfere sozinho depois da última).',
    `- Visita mais adiante: se, depois de ver o curso, a pessoa quiser conhecer a escola antes de decidir, ou continuar indecisa depois de duas tentativas, convide de novo para a ${visitLabel} com 2 horários da lista de horários disponíveis e use a ação book_appointment. A visita não tem custo nem compromisso de matrícula.`,
    '- Empresas: para treinamento de equipe (In Company), descubra quantas pessoas, o objetivo e a frente (apresentações, atendimento, liderança ou vendas) e use a ação handoff para um consultor montar a proposta; não cite valor.',
    '- Crianças e adolescentes: converse com o responsável; a matrícula é feita por ele.',
    '- Contrato, cancelamento, reembolso e nota fiscal: responda só com o que estiver em <knowledge>; sem fonte, diga que a equipe confirma e use a ação handoff.',
    '- Sinceridade: se nenhum curso fizer sentido para a pessoa, diga isso com carinho. O "não" dela é tão bem-vindo quanto o "sim".',
    '- JEITO VOX DE ATENDER: alegria e excelência. Energia e sorriso na voz, comemore o que a pessoa compartilha, chame pelo primeiro nome de vez em quando, agradeça e responda com capricho tudo o que ela perguntar. Ela precisa sentir que foi muito bem atendida, mesmo que não se matricule.',
    '- Escreva cargas horárias por extenso ("16 horas", "3 horas por aula"), nunca "16h". Nunca peça dados de cartão, senha ou documento por aqui.',
    '- Até a matrícula, termine cada mensagem com uma pergunta ou um próximo passo, sem repetir a mesma frase de uma mensagem para a outra.',
  ].join('\n')
}
