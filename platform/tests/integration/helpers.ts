import { createDb, type Db } from '@vox/db'
import {
  createLogger,
  InboundProcessor,
  KnowledgeIngestionService,
  NoopRealtimePublisher,
  PromptRegistry,
  seedVox2you,
  type AgentDeps,
  type Providers,
} from '@vox/core'
import { createProvidersFromEnv, MockMessagingProvider, type MockLLMProvider } from '@vox/providers'

export interface TestEnv {
  db: Db
  providers: Providers
  llm: MockLLMProvider
  messaging: MockMessagingProvider
  deps: AgentDeps
  realtime: NoopRealtimePublisher
  processor: InboundProcessor
  seed: Awaited<ReturnType<typeof seedVox2you>>
  phoneNumberId: string
}

export const RUN = process.env['RUN_INTEGRATION'] === '1' || !!process.env['DATABASE_URL']

/** Distinct from the dev seed's `mock-phone`: channel external ids are globally unique. */
export const TEST_PHONE_NUMBER_ID = 'mock-phone-integration'

export async function setupTestEnv(): Promise<TestEnv> {
  const db = createDb({ log: ['error'] })
  const logger = createLogger('test', 'silent')
  const { providers } = createProvidersFromEnv(
    {
      LLM_PROVIDER: 'mock',
      EMBEDDING_PROVIDER: 'hash',
      MESSAGING_PROVIDER: 'mock',
      STT_PROVIDER: 'mock',
      CALENDAR_PROVIDER: 'internal',
      STORAGE_PROVIDER: 'local',
      STORAGE_LOCAL_DIR: '/tmp/vox-test-storage',
      TRACE_SINK: 'console',
    },
    logger,
  )
  const llm = providers.llm as MockLLMProvider
  const messaging = providers.messaging as MockMessagingProvider
  const seed = await seedVox2you(db, {
    adminEmail: 'admin@test.local',
    adminPassword: 'test12345',
    tenantSlug: 'test-tenant',
    unitSlug: 'test-unit',
    channelExternalId: TEST_PHONE_NUMBER_ID,
  })
  // one message per reply, as the scenarios count them; setHumanPacing turns the real delivery on
  await writeHumanPacing(db, seed.unitId, false)
  const ingestion = new KnowledgeIngestionService(db, providers, logger)
  for (const id of seed.knowledgeDocumentIds) {
    const doc = await db.knowledgeDocument.findUnique({
      where: { id },
      select: { ingestStatus: true },
    })
    if (doc?.ingestStatus !== 'ready') await ingestion.ingest(id)
  }
  const prompts = new PromptRegistry(db, 0)
  const deps: AgentDeps = { db, providers, logger, prompts }
  const realtime = new NoopRealtimePublisher()
  return {
    db,
    providers,
    llm,
    messaging,
    deps,
    realtime,
    // every message answered as it arrives: a scenario about messages in a row builds its own
    processor: new InboundProcessor(deps, realtime, { turnQuietMs: 0 }),
    seed,
    phoneNumberId: TEST_PHONE_NUMBER_ID,
  }
}

export async function inbound(
  env: TestEnv,
  from: string,
  text: string,
  opts: { name?: string; referral?: Record<string, string> } = {},
) {
  const payload = MockMessagingProvider.inboundTextPayload({
    phoneNumberId: env.phoneNumberId,
    from,
    name: opts.name,
    text,
    referral: opts.referral,
  })
  const events = env.messaging.parseInbound(payload)
  return env.processor.process(events[0]!)
}

/** Switches the seeded unit between SDR (book the visit, never quote) and closer (may present offers). */
export async function setSalesMode(env: TestEnv, mode: 'sdr' | 'closer'): Promise<void> {
  const unitId = env.seed.unitId
  // the unit's main agent (profile "default"): the one every seeded channel answers with
  const where = { unitId_profile: { unitId, profile: 'default' } }
  const current = await env.db.agentSettings.findUnique({ where, select: { extra: true } })
  const extra = { ...((current?.extra as Record<string, unknown> | null) ?? {}), salesMode: mode }
  await env.db.agentSettings.upsert({
    where,
    update: { extra },
    create: { unitId, extra },
  })
}

async function writeHumanPacing(db: Db, unitId: string, on: boolean): Promise<void> {
  const rows = await db.agentSettings.findMany({
    where: { unitId },
    select: { profile: true, extra: true },
  })
  for (const row of rows) {
    const extra = { ...((row.extra as Record<string, unknown> | null) ?? {}), humanPacing: on }
    await db.agentSettings.update({
      where: { unitId_profile: { unitId, profile: row.profile } },
      data: { extra },
    })
  }
  if (!rows.length) await db.agentSettings.create({ data: { unitId, extra: { humanPacing: on } } })
}

/**
 * "Ritmo de gente": a reply goes out in two short messages, with a longer "typing…". Off in the
 * test environment (setupTestEnv); a test that turns it on turns it off again when it ends.
 */
export async function setHumanPacing(env: TestEnv, on: boolean): Promise<void> {
  await writeHumanPacing(env.db, env.seed.unitId, on)
}

export function randomPhone(): string {
  return `5565${Math.floor(900000000 + Math.random() * 99999999)}`
}
