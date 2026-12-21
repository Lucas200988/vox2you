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
export const DEFAULT_VISIT_LABEL = 'visita presencial na unidade'

export interface ResolvedAgentSettings {
  unitId: string
  enabled: boolean
  agentName: string
  /** sdr: only qualifies and books the in-person visit, never quotes prices. closer: may present offers. */
  salesMode: SalesMode
  visitLabel: string
  /** Practical details sent with every booking confirmation (where to go, what to bring, parking…) */
  visitInstructions: string | null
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
}

export const DEFAULT_VOICE = 'marin'

export async function loadAgentSettings(
  db: Db | DbTx,
  unitId: string,
  defaults: ModelRouting,
): Promise<ResolvedAgentSettings> {
  const row = await db.agentSettings.findUnique({ where: { unitId } })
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
      voiceReplies?: boolean
      voiceName?: string
      imageUnderstanding?: boolean
      reactions?: boolean
    } | null) ?? {}
  return {
    unitId,
    enabled: row?.enabled ?? true,
    agentName: row?.agentName ?? 'Consultor VOX',
    salesMode: extra.salesMode === 'closer' ? 'closer' : 'sdr',
    visitLabel: extra.visitLabel?.trim() || DEFAULT_VISIT_LABEL,
    visitInstructions: extra.visitInstructions?.trim() || null,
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
  }
}
