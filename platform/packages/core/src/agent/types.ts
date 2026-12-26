import type { Db } from '@vox/db'
import type {
  AgentAction,
  Classification,
  Extraction,
  Generation,
  SalesBrain,
  ValidationResult,
} from '@vox/shared'
import type { Logger } from '../logger.js'
import type { Providers } from '../providers/index.js'
import type { PromptRegistry } from '../prompts/registry.js'
import type { ResolvedAgentSettings } from '../settings/agent-settings.js'
import type { ClosedDate } from '../settings/unit-closed-dates.js'
import type { AgentCatalog } from '../catalog/product-service.js'
import type { WantedTime } from './slot-offer.js'
import type { SearchHit } from '../knowledge/search-service.js'
import type { AvailableSlot } from '../providers/calendar.js'
import type { TraceHandle } from '../providers/trace.js'
import type { BudgetHistory } from './budget.js'
import type { AdContext } from './opening.js'
import type { TierAccess } from './price-tiers.js'
import type { Rest } from './wrap-up.js'

export interface AgentDeps {
  db: Db
  providers: Providers
  logger: Logger
  prompts: PromptRegistry
  /** Pre-resolves tenant-scoped providers (CRM-managed credentials) before work runs under `runWithTenant`. */
  warmTenant?: (tenantId: string) => Promise<void>
}

export interface AgentRunInput {
  tenantId: string
  unitId: string
  conversationId: string
  /** The inbound message that triggered this run (null for playground/simulated inputs without persistence) */
  inboundMessageId?: string | null
  /** Follow-ups put on hold when this message arrived: a closing "ok" gives them back (see `wrap-up.ts`) */
  heldFollowUpIds?: string[]
  text: string
  kind: 'reply' | 'playground' | 'followup'
  env?: 'production' | 'staging'
  overrides?: { promptVersion?: number; model?: string; persona?: string }
  /** When true, no outbound message is sent and CRM side effects are limited (playground). */
  dryRun?: boolean
}

export interface MemorySnapshot {
  contact: {
    id: string
    name: string | null
    firstName: string | null
    phone: string | null
    email: string | null
    profileType: string | null
    source: string | null
    city: string | null
    company?: { name: string } | null
    /** Marked by a CRM user as not a sales contact: the agent stays silent */
    nonCommercialReason?: string | null
  }
  lead: {
    id: string
    stageKey: string
    stageName: string
    score: number
    ownerId: string | null
    interestProductId: string | null
    recommendedProductId: string | null
    doNotContactUntil: Date | null
    createdAt: Date
  } | null
  conversation: {
    id: string
    mode: string
    summary: string | null
    lastInboundAt: Date | null
    channelKind: string
    channelId: string
    contactId: string
    unitId: string
    leadId: string | null
  }
  recent: Array<{
    id: string
    direction: 'inbound' | 'outbound'
    authorType: string
    text: string
    createdAt: Date
    /** The agent's message telling the customer a consultant takes over (its run ended in a hand-off) */
    handoff?: boolean
  }>
  facts: Array<{ id: string; key: string; value: string; source: string; confidence: number }>
  inboundCount: number
  outboundCount: number
  appointmentsCount: number
  /** Next scheduled/confirmed appointment for the lead (what "remarcar"/"cancelar" refer to) */
  upcomingAppointment: { id: string; startsAt: Date; endsAt: Date; status: string; kind: string } | null
  consecutiveBlockedRuns: number
  /** Objections the agent already answered in this conversation (drives the 3-attempts-then-handoff rule) */
  objectionAttempts: number
  /** Earlier price questions: the first is a question, a repeat counts as an objection */
  priceAsks: number
  /** Price objections the agent already answered: the next table only opens after the value was defended once */
  priceObjections: number
  /** Replies that presented the courses after the visit was not accepted (SDR, see agent/connection.ts) */
  courseOverviews: number
  /** Closer: whether the agent already asked how much the customer plans to invest, and offered what fits */
  budget?: BudgetHistory
  optedOut: boolean
}

export interface StepRecord {
  name: string
  ms: number
  model?: string
  tokensIn?: number
  tokensOut?: number
  /** Prompt tokens read from the provider's cache and written to it (billed apart from tokensIn) */
  cacheRead?: number
  cacheWrite?: number
  costUsd?: number
  skipped?: boolean
  note?: string
}

/** What the model calls of one step used */
export interface StepUsage {
  model: string
  tokensIn: number
  tokensOut: number
  costUsd: number
  cacheRead?: number
  cacheWrite?: number
}

/** Mutable pipeline state shared by steps. */
export interface AgentContext {
  input: AgentRunInput
  deps: AgentDeps
  runId: string
  startedAt: number
  trace: TraceHandle
  settings: ResolvedAgentSettings
  unit: {
    id: string
    name: string
    city: string | null
    state: string | null
    address: string | null
    /** Map pin for the visit confirmation (null when not registered) */
    latitude: number | null
    longitude: number | null
    phone: string | null
    timezone: string
    /** Length of a visit on the unit's default calendar (minutes) */
    visitDurationMin: number | null
    /** Link of the unit's Instagram profile (null when not registered) */
    instagramUrl: string | null
    /** Days the unit does not open (holidays, recesses) */
    closedDates: ClosedDate[]
  }
  salesBrain: SalesBrain
  salesBrainVersion: number
  promptVersions: Record<string, number>
  text: string // normalized customer text
  memory: MemorySnapshot
  classification: Classification | null
  extraction: Extraction | null
  catalog: AgentCatalog | null
  knowledge: SearchHit[]
  retrievalConfidence: number
  /** Every free time of the window: a booking is checked against these */
  slots: AvailableSlot[] | null
  /** What the agent was shown of them first, and the day and time the person asked for */
  slotOffer: { picks: AvailableSlot[]; wanted: WantedTime } | null
  generation: Generation | null
  validation: ValidationResult | null
  finalReply: string | null
  /** A visit was booked in this run: the unit's map pin follows the reply */
  sendVisitLocation?: boolean
  /** Closer with more than one price table: the tables this reply may use (agent/price-tiers.ts) */
  tiers?: TierAccess | null
  /** Set when the customer is objecting to the visit: which attempt this reply is, out of how many */
  objection?: { attempt: number; limit: number } | null
  /** The customer message that triggered this run (loaded once; null for playground/follow-ups) */
  inbound?: { type: string; providerMessageId: string | null } | null
  /** The reaction on the customer's first message already went out: no second one in this run */
  reacted?: boolean
  /** The customer only acknowledged and nothing was pending: no reply is written (agent/wrap-up.ts) */
  rest?: Rest | null
  /** The ad the customer came from, when there was one (agent/opening.ts) */
  ad?: AdContext | null
  actions: AgentAction[]
  decision: 'reply' | 'handoff' | 'silent' | 'template_required' | 'blocked'
  decisionReason: string | null
  confidence: number
  steps: StepRecord[]
  /** Model usage of each step, kept until the step's record is written */
  stepUsage: Record<string, StepUsage>
  usage: { inputTokens: number; outputTokens: number; costUsd: number }
  model: string | null
  handoffReason: string | null
  stageSuggestion: string | null
  toolCalls: Array<{ name: string; input: unknown; output: unknown; ms: number; error?: string }>
}

export interface AgentRunResult {
  runId: string
  decision: AgentContext['decision']
  decisionReason: string | null
  reply: string | null
  actions: AgentAction[]
  classification: Classification | null
  extraction: Extraction | null
  validation: ValidationResult | null
  confidence: number
  retrievalConfidence: number
  sourceIds: string[]
  knowledge: Array<{ chunkId: string; title: string; score: number }>
  catalogUsed: boolean
  slots: AvailableSlot[] | null
  steps: StepRecord[]
  usage: AgentContext['usage']
  latencyMs: number
  model: string | null
  handoffReason: string | null
  outboundMessageId: string | null
  leadId: string | null
  score: number | null
  scoreReasons: string[]
  stage: string | null
  nextBestAction: string | null
  followUpAt: Date | null
}
