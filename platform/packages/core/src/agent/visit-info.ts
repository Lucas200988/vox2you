import { formatInZone } from '@vox/shared'

/** What the agent knows about the place the lead is invited to. */
export interface VisitUnit {
  name: string
  address: string | null
  city: string | null
  state: string | null
  phone: string | null
  timezone: string
}

export interface BusinessHoursRule {
  /** ISO weekday as in Luxon: 1 = Monday … 7 = Sunday */
  weekday: number
  start: string
  end: string
}

const WEEKDAYS = ['', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom']

/** How the school is named in every message a lead receives. */
export const BRAND_NAME = 'VOX'
const LONG_BRAND = /\bVOX\s?2\s?YOU\b/gi

/** "VOX2you" → "VOX" in text that goes to a lead (the model sometimes writes the long name). */
export function applyBrandName(text: string): string {
  return text.replace(LONG_BRAND, BRAND_NAME)
}

/** "VOX Cuiabá", whether the unit is registered as "Cuiabá" or "VOX2you Cuiabá". */
export function unitDisplayName(name: string): string {
  const short = applyBrandName(name).trim()
  return /^VOX\b/i.test(short) ? short : `${BRAND_NAME} ${short}`
}

function fullAddress(unit: VisitUnit): string | null {
  if (!unit.address?.trim()) return null
  const address = unit.address.trim()
  const city = unit.city?.trim()
  const place =
    city && !address.toLowerCase().includes(city.toLowerCase())
      ? `${city}${unit.state ? `/${unit.state}` : ''}`
      : ''
  return place ? `${address}, ${place}` : address
}

/** A Google Maps link that opens the unit's address on any phone (address only: no brand in the URL). */
export function mapsLink(unit: VisitUnit): string | null {
  const address = fullAddress(unit)
  if (!address) return null
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`
}

/** "seg a qui 09:00–22:00; sex 09:00–19:00; sáb 08:00–13:00" */
export function renderBusinessHours(rules: BusinessHoursRule[]): string | null {
  if (!rules.length) return null
  const byHours = new Map<string, number[]>()
  for (const r of [...rules].sort((a, b) => a.weekday - b.weekday)) {
    const key = `${r.start}–${r.end}`
    const days = byHours.get(key) ?? []
    if (!days.includes(r.weekday)) days.push(r.weekday)
    byHours.set(key, days)
  }
  const parts: Array<{ first: number; text: string }> = []
  for (const [hours, days] of byHours) {
    // group consecutive weekdays into ranges: 1,2,3,4 → "seg a qui"
    const ranges: number[][] = []
    for (const d of days) {
      const last = ranges[ranges.length - 1]
      if (last && d === last[last.length - 1]! + 1) last.push(d)
      else ranges.push([d])
    }
    const label = ranges
      .map((r) =>
        r.length > 2
          ? `${WEEKDAYS[r[0]!]} a ${WEEKDAYS[r[r.length - 1]!]}`
          : r.map((d) => WEEKDAYS[d]).join(', '),
      )
      .join(', ')
    parts.push({ first: days[0]!, text: `${label} ${hours}` })
  }
  return parts
    .sort((a, b) => a.first - b.first)
    .map((p) => p.text)
    .join('; ')
}

/**
 * The unit's practical details for the system prompt, so the agent can answer "onde fica?", "até que
 * horas abre?" or "como funciona a visita?" from real data instead of promising to check.
 */
export function renderUnitInfo(
  unit: VisitUnit,
  opts: {
    businessHours: BusinessHoursRule[]
    visitInstructions: string | null
    visitLabel: string
    /** The calendar's slot length: the only visit duration the agent may quote */
    visitDurationMin?: number | null
    /** Link of the unit's Instagram profile, when the team registered one */
    instagramUrl?: string | null
  },
): string {
  const address = fullAddress(unit)
  const hours = renderBusinessHours(opts.businessHours)
  const lines = [
    '## Dados da unidade (fonte autorizada: use quando perguntarem e para convidar)',
    `Unidade: ${unitDisplayName(unit.name)}`,
    `Nas mensagens, chame a escola só de "${BRAND_NAME}" (nunca escreva "VOX2you").`,
    address
      ? `Endereço: ${address}`
      : 'Endereço: não cadastrado (não invente; diga que envia na confirmação)',
    unit.phone ? `Telefone: ${unit.phone}` : '',
    hours ? `Horário de funcionamento: ${hours}` : '',
    opts.visitDurationMin
      ? `Duração da ${opts.visitLabel}: cerca de ${opts.visitDurationMin} minutos (é a única duração que você pode citar; nunca diga outra)`
      : 'Duração da visita: não informada (não cite duração)',
    opts.visitInstructions?.trim()
      ? `Sobre a ${opts.visitLabel}: ${opts.visitInstructions.trim()}`
      : '',
    opts.instagramUrl
      ? `Instagram da unidade: ${opts.instagramUrl} (fotos e vídeos das turmas e do dia a dia, sempre atualizados). Indique quando a pessoa pedir fotos ou quiser ver o espaço, as turmas ou resultados de alunos: no máximo uma vez na conversa, copiando o link exatamente como está, e sempre junto do convite para a visita, nunca no lugar dele.`
      : '',
  ]
  return lines.filter(Boolean).join('\n')
}

const CONFIRMATION_HEAD = '✅ Agendamento confirmado: '

/** What the agent itself wrote in a reply, without the confirmation block appended to it. */
export function withoutVisitConfirmation(text: string): string {
  const at = text.indexOf(CONFIRMATION_HEAD)
  return at === -1 ? text : text.slice(0, at)
}

/**
 * The confirmation appended to the reply once a visit is booked. Deterministic (no LLM), so date, time,
 * address and directions are always complete and correct, whatever the model wrote before it.
 */
export function visitConfirmationText(input: {
  unit: VisitUnit
  start: Date
  end: Date
  visitLabel: string
  visitInstructions: string | null
}): string {
  const { unit } = input
  const when = formatInZone(input.start, unit.timezone, "EEEE, dd/MM 'às' HH:mm")
  const minutes = Math.round((input.end.getTime() - input.start.getTime()) / 60_000)
  const address = fullAddress(unit)
  const maps = mapsLink(unit)
  return [
    `${CONFIRMATION_HEAD}${input.visitLabel}`,
    `📅 ${when}`,
    `📍 ${unitDisplayName(unit.name)}${address ? ` — ${address}` : ''}`,
    maps ? `🗺️ Como chegar: ${maps}` : '',
    minutes > 0 ? `⏱️ Duração: cerca de ${minutes} min` : '',
    input.visitInstructions?.trim() ? `ℹ️ ${input.visitInstructions.trim()}` : '',
    unit.phone ? `📞 ${unit.phone}` : '',
    'Se precisar remarcar, é só me avisar por aqui.',
  ]
    .filter(Boolean)
    .join('\n')
}
