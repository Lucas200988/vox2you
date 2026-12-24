import type { Db, DbTx, Prisma } from '@vox/db'
import { SalesBrainSchema, type SalesBrain } from '@vox/shared'
import { DEFAULT_SALES_BRAIN } from './defaults.js'
import { DEFAULT_CLOSER_BRAIN } from './closer-defaults.js'
import { DEFAULT_AGENT_PROFILE, type SalesMode } from '../settings/agent-settings.js'
import { NotFoundError } from '../errors.js'
import type { TenantContext } from '../tenant/context.js'

export class SalesBrainService {
  constructor(private readonly db: Db | DbTx) {}

  /** The platform's playbook for a sales mode: what an agent uses until its own version is published. */
  static defaultsFor(mode: SalesMode): SalesBrain {
    return mode === 'closer' ? DEFAULT_CLOSER_BRAIN : DEFAULT_SALES_BRAIN
  }

  /**
   * The published playbook of one of the unit's agents. `mode` picks the fallback while that agent
   * has nothing published (a closer must not run on the SDR script, and the other way around).
   */
  async resolve(
    unitId: string,
    env: 'production' | 'staging' = 'production',
    profile: string = DEFAULT_AGENT_PROFILE,
    mode: SalesMode = 'sdr',
  ): Promise<{ brain: SalesBrain; version: number }> {
    const fallback = SalesBrainService.defaultsFor(mode)
    const row =
      (env === 'staging' ? await this.db.salesBrainVersion.findFirst({ where: { unitId, profile, status: 'staging' }, orderBy: { version: 'desc' } }) : null) ??
      (await this.db.salesBrainVersion.findFirst({ where: { unitId, profile, status: 'production' }, orderBy: { version: 'desc' } }))
    if (!row) return { brain: fallback, version: 0 }
    const parsed = SalesBrainSchema.safeParse(row.content)
    return { brain: parsed.success ? parsed.data : fallback, version: row.version }
  }

  async list(ctx: TenantContext, unitId: string, profile: string = DEFAULT_AGENT_PROFILE) {
    return this.db.salesBrainVersion.findMany({ where: { unitId, profile, unit: { tenantId: ctx.tenantId } }, orderBy: { version: 'desc' } })
  }

  async createDraft(ctx: TenantContext, unitId: string, content: unknown, changelog?: string, profile: string = DEFAULT_AGENT_PROFILE) {
    const unit = await this.db.unit.findFirst({ where: { id: unitId, tenantId: ctx.tenantId } })
    if (!unit) throw new NotFoundError('Unit', unitId)
    const brain = SalesBrainSchema.parse(content)
    const last = await this.db.salesBrainVersion.findFirst({ where: { unitId, profile }, orderBy: { version: 'desc' } })
    return this.db.salesBrainVersion.create({
      data: { unitId, profile, version: (last?.version ?? 0) + 1, status: 'draft', content: brain as unknown as Prisma.InputJsonValue, changelog: changelog ?? null, createdBy: ctx.userId ?? null },
    })
  }

  async publish(ctx: TenantContext, versionId: string) {
    const version = await this.db.salesBrainVersion.findFirst({ where: { id: versionId, unit: { tenantId: ctx.tenantId } } })
    if (!version) throw new NotFoundError('SalesBrainVersion', versionId)
    // one production playbook per agent: publishing Arthur's never archives Gabi's
    await this.db.salesBrainVersion.updateMany({ where: { unitId: version.unitId, profile: version.profile, status: 'production' }, data: { status: 'archived' } })
    return this.db.salesBrainVersion.update({ where: { id: versionId }, data: { status: 'production', publishedAt: new Date() } })
  }

  /** Compact textual rendering for prompts (keeps tokens low). */
  static render(brain: SalesBrain): string {
    const lines: string[] = []
    if (brain.methodology) lines.push(`Metodologia: ${brain.methodology}`)
    if (brain.toneGuidelines.length) lines.push(`Tom: ${brain.toneGuidelines.join(' ')}`)
    if (brain.discoveryQuestions.length) lines.push(`Perguntas de descoberta (repertório: escolha no máximo 3 na conversa inteira, uma por vez, só se ainda não souber a resposta):${brain.discoveryQuestions.join(' | ')}`)
    if (brain.personas.length) lines.push(`Personas: ${brain.personas.map((p) => `${p.name}: ${p.description} → produtos: ${p.recommendedProducts.join(', ')}`).join(' || ')}`)
    if (brain.objections.length) lines.push(`Objeções: ${brain.objections.map((o) => `[${o.key}] ${o.strategy}${o.responseHints.length ? ` Ex. (um por tentativa, nesta ordem): ${o.responseHints.slice(0, 3).map((h) => `"${h}"`).join(' / ')}` : ''}`).join(' || ')}`)
    if (brain.proofPoints.length) lines.push(`Provas: ${brain.proofPoints.join(' | ')}`)
    if (brain.stories.length) lines.push(`Histórias: ${brain.stories.join(' | ')}`)
    if (brain.salesTriggers.length) lines.push(`Gatilhos de venda autorizados (use só estes, um por vez, quando fizer sentido): ${brain.salesTriggers.join(' | ')}`)
    if (brain.commercialRules.length) lines.push(`Regras comerciais: ${brain.commercialRules.join(' | ')}`)
    if (brain.discountRules.length) lines.push(`Descontos: ${brain.discountRules.join(' | ')}`)
    if (brain.nextBestStepRules.length) lines.push(`Próximo passo: ${brain.nextBestStepRules.join(' | ')}`)
    if (brain.qualificationCriteria.length) lines.push(`Qualificação: ${brain.qualificationCriteria.join(' | ')}`)
    if (brain.forbidden.length) lines.push(`Proibido: ${brain.forbidden.join(' | ')}`)
    return lines.join('\n')
  }

  static signalsCatalog(brain: SalesBrain): string {
    return brain.signals.map((s) => `${s.key}: ${s.meaning}`).join('; ')
  }
}
