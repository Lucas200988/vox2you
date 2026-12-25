import type { Db, DbTx } from '@vox/db'
import type { ModelRouting } from '../providers/llm.js'

export interface HandoffRules {
  onHumanRequest: boolean
  onComplaint: boolean
  onEmotional: boolean
  onDiscountRequest: boolean
  onB2BComplex: boolean
  onLowConfidence: boolean
  onRepeatedFailures: number // consecutive blocked runs before handoff
  /** Objections the agent tries to overcome itself before a consultant takes over (0 = old behaviour) */
  onObjectionAttempts: number
  onHighScore: number | null // score threshold to notify/assign human (0 = disabled)
  keywords: string[]
}

export const DEFAULT_HANDOFF_RULES: HandoffRules = {
  onHumanRequest: true,
  onComplaint: true,
  onEmotional: true,
  onDiscountRequest: true,
  onB2BComplex: true,
  onLowConfidence: true,
  onRepeatedFailures: 2,
  onObjectionAttempts: 3,
  onHighScore: null,
  keywords: [],
}

export type SalesMode = 'sdr' | 'closer'
/** The unit's main agent. Extra agents get their own key and answer on the channel bound to it. */
export const DEFAULT_AGENT_PROFILE = 'default'
export const DEFAULT_VISIT_LABEL = 'visita presencial na unidade'

export interface ResolvedAgentSettings {
  unitId: string
  /** Which of the unit's agents these settings belong to (AgentSettings.profile) */
  profile: string
  enabled: boolean
  agentName: string
  /** sdr: only qualifies and books the in-person visit, never quotes prices. closer: may present offers. */
  salesMode: SalesMode
  visitLabel: string
  /** Practical details sent with every booking confirmation (where to go, what to bring, parking…) */
  visitInstructions: string | null
  /** Closer mode: what happens after paying (contract, welcome, first class), sent with the payment link */
  paymentInstructions: string | null
  persona: string | null
  tone: string | null
  models: ModelRouting
  maxReplyChars: number
  maxQuestionsPerReply: number
  minConfidence: number
  autoStageTransitions: boolean
  handoffRules: HandoffRules
  businessHours: Array<{ weekday: number; start: string; end: string }>
  outOfHoursMessage: string | null
  language: string
  /** Run the LLM verifier on commercial replies (extra cost). From AgentSettings.extra.llmVerify */
  extraLlmVerify?: boolean
  /** Customer sent a voice note → reply with one (falls back to text). extra.voiceReplies, default on */
  voiceReplies: boolean
  /** OpenAI voice id (marin, coral, shimmer, sage…) */
  voiceName: string
  /** Describe photos the customer sends so the agent can use them. extra.imageUnderstanding, default on */
  imageUnderstanding: boolean
  /** Occasional emoji reaction on the customer's message. extra.reactions, default on */
  reactions: boolean
  /**
   * Replies delivered the way a person writes: one answer to messages sent in a row, "typing…" for
   * as long as the text takes, a reply in two short messages, a reaction on the first message.
   * extra.humanPacing, default on
   */
  humanPacing: boolean
}

export const DEFAULT_VOICE = 'marin'

export async function loadAgentSettings(
  db: Db | DbTx,
  unitId: string,
  defaults: ModelRouting,
  profile: string = DEFAULT_AGENT_PROFILE,
): Promise<ResolvedAgentSettings> {
  const row = await db.agentSettings.findUnique({ where: { unitId_profile: { unitId, profile } } })
  const models = { ...defaults, ...((row?.models as Partial<ModelRouting> | null) ?? {}) }
  const handoffRules = {
    ...DEFAULT_HANDOFF_RULES,
    ...((row?.handoffRules as Partial<HandoffRules> | null) ?? {}),
  }
  const bh =
    (
      row?.businessHours as {
        rules?: Array<{ weekday: number; start: string; end: string }>
      } | null
    )?.rules ?? []
  const extra =
    (row?.extra as {
      llmVerify?: boolean
      salesMode?: SalesMode
      visitLabel?: string
      visitInstructions?: string | null
      paymentInstructions?: string | null
      voiceReplies?: boolean
      voiceName?: string
      imageUnderstanding?: boolean
      reactions?: boolean
      humanPacing?: boolean
    } | null) ?? {}
  return {
    unitId,
    profile,
    enabled: row?.enabled ?? true,
    agentName: row?.agentName ?? 'Consultor VOX',
    salesMode: extra.salesMode === 'closer' ? 'closer' : 'sdr',
    visitLabel: extra.visitLabel?.trim() || DEFAULT_VISIT_LABEL,
    visitInstructions: extra.visitInstructions?.trim() || null,
    paymentInstructions: extra.paymentInstructions?.trim() || null,
    persona: row?.persona ?? null,
    tone: row?.tone ?? null,
    models,
    maxReplyChars: row?.maxReplyChars ?? 600,
    maxQuestionsPerReply: row?.maxQuestionsPerReply ?? 1,
    minConfidence: row?.minConfidence ?? 0.55,
    autoStageTransitions: row?.autoStageTransitions ?? true,
    handoffRules,
    businessHours: bh,
    outOfHoursMessage: row?.outOfHoursMessage ?? null,
    language: row?.language ?? 'pt-BR',
    extraLlmVerify: Boolean(extra.llmVerify),
    voiceReplies: extra.voiceReplies !== false,
    voiceName: extra.voiceName?.trim() || DEFAULT_VOICE,
    imageUnderstanding: extra.imageUnderstanding !== false,
    reactions: extra.reactions !== false,
    humanPacing: extra.humanPacing !== false,
  }
}

/** The agent that answers a conversation: the one bound to its channel. */
export async function conversationAgentProfile(
  db: Db | DbTx,
  conversationId: string,
): Promise<string> {
  const conv = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { channel: { select: { agentProfile: true } } },
  })
  return conv?.channel.agentProfile || DEFAULT_AGENT_PROFILE
}

/** Settings of the agent that answers this conversation. */
export async function loadConversationAgentSettings(
  db: Db | DbTx,
  conversation: { id: string; unitId: string },
  defaults: ModelRouting,
): Promise<ResolvedAgentSettings> {
  return loadAgentSettings(
    db,
    conversation.unitId,
    defaults,
    await conversationAgentProfile(db, conversation.id),
  )
}

/** "Arthur Vendas" → "arthur-vendas": the key that ties settings, playbook and channel together. */
export function agentProfileKey(name: string): string {
  const key = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '')
  return key && key !== DEFAULT_AGENT_PROFILE ? key : ''
}

export interface UnitAgent {
  profile: string
  agentName: string
  salesMode: SalesMode
  enabled: boolean
  isDefault: boolean
}

/** Every agent of a unit, main one first. The main agent exists even before it is configured. */
export async function listUnitAgents(db: Db | DbTx, unitId: string): Promise<UnitAgent[]> {
  const rows = await db.agentSettings.findMany({
    where: { unitId },
    select: { profile: true, agentName: true, enabled: true, extra: true },
    orderBy: { updatedAt: 'asc' },
  })
  const agents = rows.map((r) => ({
    profile: r.profile,
    agentName: r.agentName,
    salesMode:
      ((r.extra as { salesMode?: string } | null)?.salesMode === 'closer'
        ? 'closer'
        : 'sdr') as SalesMode,
    enabled: r.enabled,
    isDefault: r.profile === DEFAULT_AGENT_PROFILE,
  }))
  if (!agents.some((a) => a.isDefault))
    agents.push({
      profile: DEFAULT_AGENT_PROFILE,
      agentName: 'Consultor VOX',
      salesMode: 'sdr',
      enabled: true,
      isDefault: true,
    })
  return agents.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
}
