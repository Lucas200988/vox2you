import {
  extractMoneyMentions,
  formatBrl,
  OFFER_TIERS,
  parseBrlAmount,
  stripAccents,
} from '@vox/shared'
import type { OfferTier } from '@vox/shared'
import {
  TIER_RANK,
  type AgentCatalog,
  type AgentCatalogProduct,
} from '../catalog/product-service.js'
import { budgetStepOf } from './budget.js'

/**
 * Closer mode: a course can have up to three price tables. The full price is where every
 * conversation starts. The price traded for referrals opens when the lead resists the full one. The
 * last price opens when the lead still resists and the amount is all that is left in the way: first
 * for payment in cash, and in installments only on the agent's last attempt. The model never sees a
 * table that is still closed, so it cannot give it away: the catalog in the prompt carries the full
 * price only, and an opened table arrives as a hint for that reply.
 */

type Offer = AgentCatalogProduct['offers'][number]
type ClassificationLike = { intent?: unknown; signals?: unknown } | null | undefined

/** Some course has more than the full price table */
export function hasPriceTiers(catalog: AgentCatalog | null): boolean {
  return (catalog ?? []).some((p) => p.offers.some((o) => o.tier !== 'standard'))
}

/** The catalog every prompt starts from: the full price table only */
export function standardCatalog(catalog: AgentCatalog): AgentCatalog {
  return catalog.map((p) => ({ ...p, offers: p.offers.filter((o) => o.tier === 'standard') }))
}

const fold = (s: string) => stripAccents(s).toLowerCase()
const cents = (n: number) => Math.round(n * 100)

const signalsOf = (c: ClassificationLike): string[] =>
  Array.isArray(c?.signals) ? c.signals.map(String) : []

/** "9.417", "7.337,00": an amount typed without "R$", as a consultant often does */
const BARE_AMOUNT = /(?<![\d.,])\d{1,3}(?:\.\d{3})+(?:,\d{2})?(?!\d)/g

/** Every amount the messages carry, in cents */
function amountsSaid(texts: string[]): Set<number> {
  const said = new Set<number>()
  for (const text of texts)
    for (const mention of [...extractMoneyMentions(text), ...(text.match(BARE_AMOUNT) ?? [])]) {
      const amount = parseBrlAmount(mention)
      if (amount !== null) said.add(cents(amount))
    }
  return said
}

const paidAmount = (o: Offer) =>
  o.promoPrice !== null && o.promoPrice < o.listPrice ? o.promoPrice : o.listPrice

/** What tells one table from another in a message: the amount paid and the installment */
function offerAmounts(o: Offer): number[] {
  return o.installmentValue !== null ? [paidAmount(o), o.installmentValue] : [paidAmount(o)]
}

function tiersSaid(said: Set<number>, catalog: AgentCatalog): Map<string, Set<OfferTier>> {
  const out = new Map<string, Set<OfferTier>>()
  for (const p of catalog) {
    const tiers = new Set<OfferTier>()
    // an amount two tables share tells of the higher table only
    const taken = new Set<number>()
    for (const tier of OFFER_TIERS) {
      const amounts = p.offers
        .filter((o) => o.tier === tier)
        .flatMap(offerAmounts)
        .map(cents)
      if (amounts.some((a) => !taken.has(a) && said.has(a))) tiers.add(tier)
      for (const a of amounts) taken.add(a)
    }
    if (tiers.size) out.set(p.id, tiers)
  }
  return out
}

/**
 * The tables of each course some message already carried, by product id. `texts` are the messages
 * sent to the customer, by the agent or by a consultant.
 */
export function quotedTiers(texts: string[], catalog: AgentCatalog): Map<string, Set<OfferTier>> {
  return tiersSaid(amountsSaid(texts), catalog)
}

const RESISTS_PRICE = [
  /\bcaro\b/,
  /\bcarissim[oa]\b/,
  /\b(muito|mto|bem|meio|tao|achei|ficou|fica|ta|esta|e) cara\b/,
  /\b(salgad|puxad|pesad)[oa]s?\b/,
  /\b(valor|preco|investimento|mensalidade|parcela)s? (e |esta |ta |ficou |fica |ficaram |muito |bem |meio |um pouco )*(alt[oa]s?|elevad[oa]s?)\b/,
  /\bdesconto|abatimento\b/,
  /\bfaz(er|em)? por menos\b/,
  /\b(baixar|abaixar|melhorar|reduzir|diminuir) (o |esse |um pouco o |no )?(valor|preco|investimento)\b/,
  /\bcondic(ao|oes) (melhor|melhores|especial|especiais)\b/,
  /\bmelhor condicao\b/,
  /\bnegoci(ar|acao|a)\b/,
  /\bmais (em conta|barat[oa]s?|acessive(l|is))\b/,
  /\bnao (cabe|encaixa|consigo pagar|posso pagar|tenho como pagar|tenho condic(ao|oes))\b/,
  /\bnao (consigo|posso|tenho como) (esse|este|com esse|arcar com esse) (valor|preco|investimento)\b/,
  /\bnao tenho (esse|tanto|todo esse) (valor|dinheiro)\b/,
  /\b(fora|acima|alem) d[aoe] (meu|minha|nosso|nossa) (orcamento|realidade|alcance|bolso)\b/,
  /\b(acima|mais) do que (eu )?(posso|consigo|esperava|imaginava|pensava)\b/,
  /\b(pesa|aperta) (no|o) (bolso|orcamento)\b/,
  /\bsem (grana|dinheiro)\b/,
  /\bnao tenho (grana|dinheiro)\b/,
]

/** Reasons not to enroll that have nothing to do with the amount */
const OTHER_REASON = [
  /\b(vou|preciso|quero|deixa eu) (pensar|ver|analisar|avaliar)\b/,
  /\bfalar com (o |a )?(meu|minha|meus)\b/,
  /\b(sem|nao tenho|falta de) tempo\b/,
  /\b(ano|mes|semestre) que vem\b/,
  /\bmais (pra|para) frente\b/,
  /\bagora nao\b/,
]
const OTHER_SIGNALS = new Set(['time_objection', 'spouse_decision', 'later'])

/**
 * The customer finds the amount high, asks for a better one, or is telling how much they can
 * invest. Being asked the budget range is not it: that reply only asks.
 */
export function resistsPrice(text: string, c: ClassificationLike): boolean {
  const budget = budgetStepOf(c)
  if (budget) return budget === 'fit'
  const signals = signalsOf(c)
  if (signals.includes('price_objection') || signals.includes('discount_request')) return true
  const folded = fold(text)
  return RESISTS_PRICE.some((re) => re.test(folded))
}

/** The amount is the only reason the customer gives in this message. */
export function onlyPriceInTheWay(text: string, c: ClassificationLike): boolean {
  if (signalsOf(c).some((s) => OTHER_SIGNALS.has(s))) return false
  const folded = fold(text)
  return !OTHER_REASON.some((re) => re.test(folded))
}

export interface TierAccess {
  /** Tables earlier messages already carried, by product id */
  quoted: Map<string, Set<OfferTier>>
  /** The table this message opens, by product id */
  unlocked: Map<string, OfferTier>
  /** Courses whose last table is open, for now, for payment in cash only */
  cashOnly: Set<string>
  /** Courses whose last table the customer heard in cash and may now keep in installments */
  extended: Set<string>
}

/**
 * Which tables are open for this reply, for each course whose full price the customer has already
 * heard. One step at a time: the referral table when the customer resists the price; then the last
 * table, when they still resist and the amount is the only reason given. The last table goes for
 * payment in cash; its installments are the last strategy, kept for the agent's last attempt. A
 * table once presented stays on the table.
 */
export function tierAccess(input: {
  catalog: AgentCatalog
  /** Messages already sent to the customer */
  sentTexts: string[]
  text: string
  classification: ClassificationLike
  /** Which objection attempt this reply is, and how many the agent has (0: no limit) */
  attempt: number
  limit: number
  /**
   * Whether the agent already answered a price objection in this conversation. False keeps the
   * referral table closed on a plain "está caro": that first reply defends the value instead.
   */
  valueDefended?: boolean
}): TierAccess {
  const said = amountsSaid(input.sentTexts)
  const quoted = tiersSaid(said, input.catalog)
  const access: TierAccess = {
    quoted,
    unlocked: new Map(),
    cashOnly: new Set(),
    extended: new Set(),
  }
  const resists = resistsPrice(input.text, input.classification)
  // answering the budget question is a price conversation, not yet the amount as the last barrier
  const onlyPrice =
    resists &&
    !budgetStepOf(input.classification) &&
    onlyPriceInTheWay(input.text, input.classification)
  const lastAttempt = input.limit <= 0 || input.attempt >= input.limit
  // a customer who said how much they can pay gets what fits; otherwise the value comes first
  const concede = input.valueDefended !== false || Boolean(budgetStepOf(input.classification))
  for (const p of input.catalog) {
    const heard = quoted.get(p.id)
    if (!heard?.has('standard')) continue
    const has = (tier: OfferTier) => p.offers.some((o) => o.tier === tier)
    if (resists) {
      if (has('referral') && !heard.has('referral')) {
        // the first "caro" is answered with what the course delivers; the trade comes if it stays
        if (concede) access.unlocked.set(p.id, 'referral')
      } else if (has('last_resort') && !heard.has('last_resort') && onlyPrice)
        access.unlocked.set(p.id, 'last_resort')
    }
    const opensNow = access.unlocked.get(p.id) === 'last_resort'
    if (!heard.has('last_resort') && !opensNow) continue
    const installments = p.offers
      .filter((o) => o.tier === 'last_resort' && o.installmentValue !== null)
      .map((o) => cents(o.installmentValue!))
    if (!installments.length || installments.some((a) => said.has(a))) continue
    if (lastAttempt && onlyPrice) {
      if (!opensNow) access.extended.add(p.id)
    } else access.cashOnly.add(p.id)
  }
  return access
}

/** The last table as it goes while its installments are closed: the amount, in cash */
function cashOffer(o: Offer): Offer {
  return {
    ...o,
    installmentsMax: null,
    installmentValue: null,
    display: `${formatBrl(paidAmount(o))} à vista no Pix`,
  }
}

/** The catalog as far as this reply may go: the offers the agent may quote and enroll with. */
export function openCatalog(catalog: AgentCatalog, access: TierAccess): AgentCatalog {
  return catalog.map((p) => {
    const tiers = new Set<OfferTier>(['standard', ...(access.quoted.get(p.id) ?? [])])
    const now = access.unlocked.get(p.id)
    if (now) tiers.add(now)
    return {
      ...p,
      offers: p.offers
        .filter((o) => tiers.has(o.tier))
        .map((o) => (o.tier === 'last_resort' && access.cashOnly.has(p.id) ? cashOffer(o) : o)),
    }
  })
}

/**
 * A course the customer heard the full price of still has a table to open, now or later: the
 * amount is the agent's to work, not a reason to pass the conversation to a person.
 */
export function tablesAhead(catalog: AgentCatalog, access: TierAccess): boolean {
  return catalog.some((p) => {
    const heard = access.quoted.get(p.id)
    return Boolean(heard?.has('standard')) && p.offers.some((o) => !heard!.has(o.tier))
  })
}

/**
 * The table the customer last heard for a course: with no offer named, the enrollment goes by it.
 * Null when only the full price was presented.
 */
export function acceptedTier(productId: string, access: TierAccess | null): OfferTier | null {
  const heard = [...(access?.quoted.get(productId) ?? [])].filter((t) => t !== 'standard')
  if (!heard.length) return null
  return heard.reduce((a, b) => (TIER_RANK[b] > TIER_RANK[a] ? b : a))
}

const offersLine = (p: AgentCatalogProduct, tier: OfferTier) =>
  p.offers
    .filter((o) => o.tier === tier)
    .map((o) => `${p.name}, oferta "${o.name}": ${o.display}`)
    .join('; ')

const NAME_THE_OFFER = 'Na ação send_payment_link, use o offerName da oferta acima.'

const REFERRAL_HOW = `Como apresentar: a VOX é franquia e não trabalha com desconto. É uma troca: a unidade subsidia parte do investimento de quem indica pessoas que também querem se comunicar melhor. Diga isso em uma frase, o novo valor em outra e peça as indicações (nome e WhatsApp de cada uma), na quantidade que a condição informar. Nunca chame de desconto nem de promoção. Só envie o link nesta condição depois de receber as indicações. ${NAME_THE_OFFER}`

const LAST_OPENING =
  'Como apresentar: confirme em poucas palavras que o valor é a única coisa que falta e apresente esta condição uma única vez, como o limite a que a unidade consegue chegar'
const LAST_CLOSING = `Não chame de desconto. Termine pedindo a decisão ("posso te enviar o link?"). Não existe valor abaixo deste: se ainda assim não couber, não invente outra condição. ${NAME_THE_OFFER}`

const LAST_CASH_HOW = `${LAST_OPENING}, válida para pagamento à vista no Pix. Não ofereça este valor parcelado. ${LAST_CLOSING}`

const LAST_ANY_HOW = `${LAST_OPENING}, de preferência para pagamento à vista no Pix. Se a pessoa disser que não consegue à vista, mantenha o valor na forma de pagamento da própria condição. ${LAST_CLOSING}`

/** What the model is told about the tables beyond the full price, for this reply only. */
export function tierHints(catalog: AgentCatalog, access: TierAccess): string[] {
  const open = openCatalog(catalog, access)
  const hints: string[] = []
  const lines = (tier: OfferTier, when: (p: AgentCatalogProduct) => boolean) =>
    open
      .filter(when)
      .map((p) => offersLine(p, tier))
      .filter(Boolean)
      .join('; ')
  const referral = lines('referral', (p) => access.unlocked.get(p.id) === 'referral')
  if (referral)
    hints.push(
      `CONDIÇÃO LIBERADA AGORA (subsídio por indicação), porque a pessoa resistiu ao valor: ${referral}. ${REFERRAL_HOW}`,
    )
  const opensLast = (p: AgentCatalogProduct) => access.unlocked.get(p.id) === 'last_resort'
  const lastCash = lines('last_resort', (p) => opensLast(p) && access.cashOnly.has(p.id))
  if (lastCash) hints.push(`ÚLTIMA CONDIÇÃO LIBERADA AGORA: ${lastCash}. ${LAST_CASH_HOW}`)
  const lastAny = lines('last_resort', (p) => opensLast(p) && !access.cashOnly.has(p.id))
  if (lastAny) hints.push(`ÚLTIMA CONDIÇÃO LIBERADA AGORA: ${lastAny}. ${LAST_ANY_HOW}`)
  const extended = lines('last_resort', (p) => access.extended.has(p.id))
  if (extended)
    hints.push(
      `ÚLTIMA ESTRATÉGIA LIBERADA AGORA: a pessoa já conhece a última condição à vista e o valor continua sendo o único impedimento. Você pode manter esse valor parcelado: ${extended}. Não chame de desconto, não existe nada além disso e termine pedindo a decisão. ${NAME_THE_OFFER}`,
    )
  const standing = open
    .flatMap((p) =>
      [...(access.quoted.get(p.id) ?? [])]
        .filter((t) => t !== 'standard' && !(t === 'last_resort' && access.extended.has(p.id)))
        .sort((a, b) => TIER_RANK[a] - TIER_RANK[b])
        .map((t) => offersLine(p, t)),
    )
    .filter(Boolean)
    .join('; ')
  if (standing)
    hints.push(
      `CONDIÇÕES JÁ APRESENTADAS A ESTA PESSOA (continuam valendo, não são desconto e você não baixa nem facilita além delas): ${standing}. A condição por indicação só vale com as indicações enviadas. Para matricular em uma delas, use na ação send_payment_link o offerName da oferta.`,
    )
  return hints
}
