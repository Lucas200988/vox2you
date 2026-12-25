'use client'

import { useEffect, useState } from 'react'
import { mutate } from 'swr'
import { api, useApi } from '@/lib/api'
import { useSession } from '@/lib/session'
import { fmtDate } from '@/lib/utils'
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Select,
  Tabs,
  Textarea,
  Toggle,
  useToast,
} from '@/components/ui/primitives'
import {
  AgentPicker,
  MAIN_AGENT,
  agentsKey,
  profileQuery,
} from '@/components/settings/agent-picker'
import { IntegrationsTab } from '@/components/settings/integrations-tab'
import { PipelineTab } from '@/components/settings/pipeline-tab'
import { UnitTab } from '@/components/settings/unit-tab'
import { UsersTab } from '@/components/settings/users-tab'

const TABS = [
  { key: 'agent', label: 'Agente' },
  { key: 'unit', label: 'Unidade' },
  { key: 'score', label: 'Score' },
  { key: 'followup', label: 'Follow-up' },
  { key: 'pipeline', label: 'Funil / SLA' },
  { key: 'users', label: 'Usuários' },
  { key: 'integrations', label: 'Integrações' },
  { key: 'automations', label: 'Automações' },
  { key: 'audit', label: 'Auditoria' },
]

export default function SettingsPage() {
  const [tab, setTab] = useState('agent')
  // Deep links from notifications, e.g. /settings?tab=integrations
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab')
    if (t && TABS.some((x) => x.key === t)) setTab(t)
  }, [])
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-3 md:p-6">
      <h1 className="text-lg font-semibold">Configurações</h1>
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'agent' && <AgentTab />}
      {tab === 'score' && <ScoreTab />}
      {tab === 'followup' && <FollowUpTab />}
      {tab === 'pipeline' && <PipelineTab />}
      {tab === 'users' && <UsersTab />}
      {tab === 'integrations' && <IntegrationsTab onGoTo={(t) => setTab(t)} />}
      {tab === 'unit' && <UnitTab />}
      {tab === 'automations' && <AutomationsTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  )
}

interface AgentSettings {
  enabled: boolean
  agentName: string
  salesMode: 'sdr' | 'closer'
  visitLabel: string
  visitInstructions: string | null
  paymentInstructions: string | null
  persona: string | null
  tone: string | null
  models: Record<string, string>
  maxReplyChars: number
  maxQuestionsPerReply: number
  minConfidence: number
  autoStageTransitions: boolean
  voiceReplies: boolean
  voiceName: string
  imageUnderstanding: boolean
  reactions: boolean
  humanPacing: boolean
  handoffRules: Record<string, unknown> & { keywords?: string[] }
  outOfHoursMessage: string | null
  businessHours: Array<{ weekday: number; start: string; end: string }>
}

/** One form per agent: the picker on top chooses which one (and creates new ones). */
function AgentTab() {
  const { unitId } = useSession()
  const [profile, setProfile] = useState(MAIN_AGENT)
  return (
    <div className="space-y-4">
      <AgentPicker unitId={unitId} value={profile} onChange={setProfile} allowCreate />
      <AgentForm key={profile} profile={profile} />
    </div>
  )
}

function AgentForm({ profile }: { profile: string }) {
  const { unitId } = useSession()
  const key = unitId ? `agent-settings?unitId=${unitId}${profileQuery(profile)}` : null
  const { data } = useApi<{ resolved: AgentSettings; defaults: Record<string, string> }>(key)
  const [s, setS] = useState<AgentSettings | null>(null)
  const toast = useToast()
  // The visit length is the default calendar's slot: the agent quotes it and bookings use it
  const calKey = unitId ? `calendars?unitId=${unitId}` : null
  const { data: cals } = useApi<{
    items: Array<{ id: string; isDefault: boolean; slotDurationMin: number }>
  }>(calKey)
  const calendar = cals?.items.find((c) => c.isDefault) ?? cals?.items[0] ?? null
  const [visitMin, setVisitMin] = useState<number | null>(null)
  useEffect(() => {
    if (data && !s) setS(data.resolved)
  }, [data, s])
  useEffect(() => {
    if (calendar && visitMin === null) setVisitMin(calendar.slotDurationMin)
  }, [calendar, visitMin])
  if (!s) return <p className="text-sm text-muted">Carregando…</p>
  const rules = s.handoffRules as Record<string, boolean | number | string[] | null>
  const setRule = (k: string, v: unknown) =>
    setS({ ...s, handoffRules: { ...s.handoffRules, [k]: v } })
  return (
    <div className="space-y-4">
      <Card title="Comportamento">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="md:col-span-2">
            <Toggle
              checked={s.enabled}
              onChange={(v) => setS({ ...s, enabled: v })}
              label="Agente ativo (responde automaticamente novas mensagens)"
            />
          </div>
          <Field label="Nome do agente">
            <Input
              value={s.agentName}
              onChange={(e) => setS({ ...s, agentName: e.target.value })}
            />
          </Field>
          <Field
            label="Modo de venda"
            hint={
              s.salesMode === 'sdr'
                ? 'SDR: qualifica e agenda a visita presencial. Nunca cita preço, parcela, desconto ou produto pelo WhatsApp; valores só na visita.'
                : 'Vendedor completo: qualifica, apresenta o curso e o investimento do catálogo, contorna objeções e envia o link de pagamento da oferta. Valores, turmas e links vêm só de Produtos.'
            }
          >
            <Select
              value={s.salesMode}
              onChange={(e) => setS({ ...s, salesMode: e.target.value as 'sdr' | 'closer' })}
            >
              <option value="sdr">SDR (agendar visita presencial)</option>
              <option value="closer">Vendedor completo (até a matrícula)</option>
            </Select>
          </Field>
          <Field
            label="Como o agente chama a visita"
            hint="Ex.: visita presencial na unidade, aula experimental, diagnóstico de comunicação"
          >
            <Input
              value={s.visitLabel}
              onChange={(e) => setS({ ...s, visitLabel: e.target.value })}
            />
          </Field>
          <Field
            label="Duração da visita (minutos)"
            hint="Tamanho de cada horário na agenda. A GABI cita só essa duração e a confirmação do agendamento mostra o mesmo valor."
          >
            <Input
              type="number"
              min={15}
              max={240}
              step={5}
              disabled={!calendar}
              value={visitMin ?? ''}
              onChange={(e) => setVisitMin(Number(e.target.value))}
            />
          </Field>
          <div className="md:col-span-2">
            <Field
              label="Orientações da visita"
              hint="Vão em toda confirmação de agendamento, junto com data, endereço, mapa e duração. Ex.: Procure a recepção no 2º andar; estacionamento na rua; a conversa inclui um diagnóstico da sua comunicação."
            >
              <Textarea
                rows={2}
                maxLength={500}
                value={s.visitInstructions ?? ''}
                onChange={(e) => setS({ ...s, visitInstructions: e.target.value })}
              />
            </Field>
          </div>
          {s.salesMode === 'closer' && (
            <div className="md:col-span-2">
              <Field
                label="Instruções de pagamento"
                hint="Vão junto com todo link de pagamento, depois do curso e do valor. Ex.: Pagou? Me manda o comprovante por aqui que a secretaria confirma a sua vaga no mesmo dia. Em branco, o agente usa um texto padrão pedindo o comprovante."
              >
                <Textarea
                  rows={2}
                  maxLength={500}
                  value={s.paymentInstructions ?? ''}
                  onChange={(e) => setS({ ...s, paymentInstructions: e.target.value })}
                />
              </Field>
            </div>
          )}
          <Field label="Confiança mínima para responder" hint="Abaixo disso, transfere para humano">
            <Input
              type="number"
              step="0.05"
              min={0}
              max={1}
              value={s.minConfidence}
              onChange={(e) => setS({ ...s, minConfidence: Number(e.target.value) })}
            />
          </Field>
          <div className="md:col-span-2">
            <Field label="Persona">
              <Textarea
                rows={2}
                value={s.persona ?? ''}
                onChange={(e) => setS({ ...s, persona: e.target.value })}
              />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field label="Tom">
              <Textarea
                rows={2}
                value={s.tone ?? ''}
                onChange={(e) => setS({ ...s, tone: e.target.value })}
              />
            </Field>
          </div>
          <Field label="Máx. caracteres por resposta">
            <Input
              type="number"
              value={s.maxReplyChars}
              onChange={(e) => setS({ ...s, maxReplyChars: Number(e.target.value) })}
            />
          </Field>
          <Field label="Máx. perguntas por resposta">
            <Input
              type="number"
              value={s.maxQuestionsPerReply}
              onChange={(e) => setS({ ...s, maxQuestionsPerReply: Number(e.target.value) })}
            />
          </Field>
          <div className="md:col-span-2">
            <Toggle
              checked={s.autoStageTransitions}
              onChange={(v) => setS({ ...s, autoStageTransitions: v })}
              label="Mover estágio automaticamente (senão, apenas sugere)"
            />
          </div>
          <div className="md:col-span-2 space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">Áudio, fotos e reações</p>
            <Toggle
              checked={s.voiceReplies}
              onChange={(v) => setS({ ...s, voiceReplies: v })}
              label="Responder em áudio quando o cliente mandar áudio"
            />
            {s.voiceReplies && (
              <Field
                label="Voz"
                hint="Vozes da OpenAI. Links, endereços e confirmações de agendamento continuam indo em texto."
              >
                <Select
                  value={s.voiceName}
                  onChange={(e) => setS({ ...s, voiceName: e.target.value })}
                >
                  <option value="marin">Marin (recomendada)</option>
                  <option value="coral">Coral</option>
                  <option value="shimmer">Shimmer</option>
                  <option value="sage">Sage</option>
                </Select>
              </Field>
            )}
            <Toggle
              checked={s.imageUnderstanding}
              onChange={(v) => setS({ ...s, imageUnderstanding: v })}
              label="Entender fotos que o cliente envia"
            />
            <Toggle
              checked={s.reactions}
              onChange={(v) => setS({ ...s, reactions: v })}
              label="Reagir com emoji às mensagens do cliente (de vez em quando)"
            />
            <Toggle
              checked={s.humanPacing}
              onChange={(v) => setS({ ...s, humanPacing: v })}
              label="Ritmo de gente: espera a pessoa terminar de escrever, “digitando…” mais longo e resposta em duas mensagens curtas"
            />
          </div>
          <div className="md:col-span-2">
            <Field label="Mensagem fora do horário (opcional)">
              <Textarea
                rows={2}
                value={s.outOfHoursMessage ?? ''}
                onChange={(e) => setS({ ...s, outOfHoursMessage: e.target.value || null })}
              />
            </Field>
          </div>
        </div>
      </Card>
      <Card
        title="Modelos por tarefa"
        actions={
          <span className="text-xs text-muted">
            padrões:{' '}
            {Object.values(data?.defaults ?? {})
              .filter((v, i, a) => a.indexOf(v) === i)
              .join(', ')}
          </span>
        }
      >
        <div className="grid gap-3 md:grid-cols-3">
          {Object.entries(s.models).map(([task, model]) => (
            <Field key={task} label={task}>
              <Input
                value={model}
                onChange={(e) => setS({ ...s, models: { ...s.models, [task]: e.target.value } })}
              />
            </Field>
          ))}
        </div>
      </Card>
      <Card title="Regras de handoff para humano">
        <div className="grid gap-2 md:grid-cols-2">
          {[
            ['onHumanRequest', 'Cliente pede atendente'],
            ['onComplaint', 'Reclamação'],
            ['onEmotional', 'Cliente irritado / situação emocional'],
            ['onDiscountRequest', 'Pedido de desconto'],
            ['onB2BComplex', 'B2B complexo'],
            ['onLowConfidence', 'Baixa confiança'],
          ].map(([k, label]) => (
            <Toggle
              key={k}
              checked={Boolean(rules[k!])}
              onChange={(v) => setRule(k!, v)}
              label={label!}
            />
          ))}
          <Field
            label="Tentativas de contornar objeção antes do handoff"
            hint="A agente tenta contornar sozinha esse número de vezes; só depois o consultor assume. 0 = transferir como antes."
          >
            <Input
              type="number"
              min={0}
              max={6}
              value={Number(rules['onObjectionAttempts'] ?? 3)}
              onChange={(e) => setRule('onObjectionAttempts', Number(e.target.value))}
            />
          </Field>
          <Field label="Falhas consecutivas antes do handoff">
            <Input
              type="number"
              value={Number(rules['onRepeatedFailures'] ?? 2)}
              onChange={(e) => setRule('onRepeatedFailures', Number(e.target.value))}
            />
          </Field>
          <Field label="Score para acionar humano (0 = desligado)">
            <Input
              type="number"
              value={Number(rules['onHighScore'] ?? 0)}
              onChange={(e) => setRule('onHighScore', Number(e.target.value) || null)}
            />
          </Field>
          <div className="md:col-span-2">
            <Field label="Palavras-chave (uma por linha)">
              <Textarea
                rows={2}
                value={((rules['keywords'] as string[]) ?? []).join('\n')}
                onChange={(e) =>
                  setRule(
                    'keywords',
                    e.target.value
                      .split('\n')
                      .map((x) => x.trim())
                      .filter(Boolean),
                  )
                }
              />
            </Field>
          </div>
        </div>
      </Card>
      <Button
        onClick={async () => {
          try {
            await api.put(`agent-settings?unitId=${unitId}${profileQuery(profile)}`, {
              enabled: s.enabled,
              agentName: s.agentName,
              salesMode: s.salesMode,
              visitLabel: s.visitLabel,
              visitInstructions: s.visitInstructions?.trim() || null,
              paymentInstructions: s.paymentInstructions?.trim() || null,
              persona: s.persona,
              tone: s.tone,
              models: s.models,
              maxReplyChars: s.maxReplyChars,
              maxQuestionsPerReply: s.maxQuestionsPerReply,
              minConfidence: s.minConfidence,
              autoStageTransitions: s.autoStageTransitions,
              voiceReplies: s.voiceReplies,
              voiceName: s.voiceName,
              imageUnderstanding: s.imageUnderstanding,
              reactions: s.reactions,
              humanPacing: s.humanPacing,
              handoffRules: s.handoffRules,
              outOfHoursMessage: s.outOfHoursMessage,
              businessHours: { rules: s.businessHours },
            })
            if (calendar && visitMin && visitMin !== calendar.slotDurationMin) {
              await api.put(`calendars/${calendar.id}`, { slotDurationMin: visitMin })
              await mutate(calKey)
            }
            await mutate(key)
            await mutate(agentsKey(unitId))
            toast.show('Configurações salvas')
          } catch (e) {
            toast.show((e as Error).message, 'err')
          }
        }}
      >
        Salvar
      </Button>
      {toast.node}
    </div>
  )
}

function ScoreTab() {
  const { unitId } = useSession()
  const key = unitId ? `scoring?unitId=${unitId}` : null
  const { data } = useApi<{ weights: Record<string, number>; defaults: Record<string, number> }>(
    key,
  )
  const [w, setW] = useState<Record<string, number> | null>(null)
  const toast = useToast()
  useEffect(() => {
    if (data && !w) setW(data.weights)
  }, [data, w])
  if (!w) return <p className="text-sm text-muted">Carregando…</p>
  return (
    <Card
      title="Pesos do lead score"
      actions={
        <Button size="sm" variant="ghost" onClick={() => setW(data!.defaults)}>
          restaurar padrão
        </Button>
      }
    >
      <p className="mb-3 text-xs text-muted">
        Cada fator contribui com peso × sinal (0–1). O score final é limitado a 0–100 e sempre
        mostra os fatores principais no lead.
      </p>
      <div className="grid gap-2 md:grid-cols-4">
        {Object.entries(w).map(([k, v]) => (
          <Field key={k} label={k}>
            <Input
              type="number"
              value={v}
              onChange={(e) => setW({ ...w, [k]: Number(e.target.value) })}
            />
          </Field>
        ))}
      </div>
      <Button
        className="mt-3"
        onClick={async () => {
          await api.put(`scoring?unitId=${unitId}`, { weights: w })
          await mutate(key)
          toast.show('Pesos salvos')
        }}
      >
        Salvar
      </Button>
      {toast.node}
    </Card>
  )
}

function FollowUpTab() {
  const { unitId } = useSession()
  const key = unitId ? `followup-policy?unitId=${unitId}` : null
  const { data } = useApi<{
    maxPerWeek: number
    minHoursBetween: number
    maxAttempts: number
    quietHoursStart: string
    quietHoursEnd: string
  }>(key)
  const [p, setP] = useState<typeof data | null>(null)
  const toast = useToast()
  useEffect(() => {
    if (data && !p) setP(data)
  }, [data, p])
  if (!p) return <p className="text-sm text-muted">Carregando…</p>
  return (
    <Card title="Política de follow-up">
      <p className="mb-3 text-sm text-muted">
        Quando o lead para de responder, a agente retoma a conversa poucas horas depois e manda uma
        última mensagem antes de a janela de 24h do WhatsApp fechar. Sem resposta, o lead vira uma
        tarefa de ligação para o consultor.
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Máx. por semana">
          <Input
            type="number"
            value={p.maxPerWeek}
            onChange={(e) => setP({ ...p, maxPerWeek: Number(e.target.value) })}
          />
        </Field>
        <Field label="Mín. horas entre follow-ups">
          <Input
            type="number"
            value={p.minHoursBetween}
            onChange={(e) => setP({ ...p, minHoursBetween: Number(e.target.value) })}
          />
        </Field>
        <Field label="Máx. retomadas seguidas sem resposta">
          <Input
            type="number"
            value={p.maxAttempts}
            onChange={(e) => setP({ ...p, maxAttempts: Number(e.target.value) })}
          />
        </Field>
        <Field label="Silêncio a partir de">
          <Input
            type="time"
            value={p.quietHoursStart}
            onChange={(e) => setP({ ...p, quietHoursStart: e.target.value })}
          />
        </Field>
        <Field label="Silêncio até">
          <Input
            type="time"
            value={p.quietHoursEnd}
            onChange={(e) => setP({ ...p, quietHoursEnd: e.target.value })}
          />
        </Field>
      </div>
      <Button
        className="mt-3"
        onClick={async () => {
          await api.put(`followup-policy?unitId=${unitId}`, p)
          await mutate(key)
          toast.show('Política salva')
        }}
      >
        Salvar
      </Button>
      {toast.node}
    </Card>
  )
}

function AutomationsTab() {
  const { data } = useApi<{
    items: Array<{
      id: string
      name: string
      trigger: string
      active: boolean
      actions: Array<{ type: string }>
      runs: Array<{ status: string; createdAt: string }>
    }>
  }>('automations')
  const toast = useToast()
  return (
    <div className="space-y-4">
      <Card title="Nova automação (evento → ações)">
        <form
          className="grid gap-2 md:grid-cols-4"
          onSubmit={async (e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            try {
              await api.post('automations', {
                name: f.get('name'),
                trigger: f.get('trigger'),
                actions: JSON.parse(String(f.get('actions'))),
              })
              await mutate('automations')
              toast.show('Automação criada')
            } catch (err) {
              toast.show((err as Error).message, 'err')
            }
          }}
        >
          <Input name="name" placeholder="Nome" required />
          <Select name="trigger" defaultValue="lead.qualified">
            {[
              'lead.created',
              'lead.qualified',
              'stage.changed',
              'handoff.requested',
              'appointment.created',
              'appointment.no_show',
              'lead.inactive',
              'consent.revoked',
              'followup.sent',
              'lead.won',
              'lead.lost',
            ].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
          <Input
            name="actions"
            className="md:col-span-1"
            defaultValue='[{"type":"create_task","title":"Ligar para o lead","kind":"call","dueInHours":1}]'
          />
          <Button type="submit">Criar</Button>
          <p className="text-[11px] text-muted md:col-span-4">
            Ações: create_task, add_tag, assign_owner, change_stage, schedule_followup,
            send_message, send_template, call_webhook, send_email, notify_user (JSON).
          </p>
        </form>
      </Card>
      <Card title="Automações">
        {(data?.items ?? []).map((a) => (
          <div
            key={a.id}
            className="flex items-center justify-between border-b py-2 text-sm last:border-0"
          >
            <div>
              <p className="font-medium">{a.name}</p>
              <p className="text-xs text-muted">
                {a.trigger} → {a.actions.map((x) => x.type).join(', ')} ·{' '}
                {a.runs.length
                  ? `última execução ${a.runs[0]!.status} ${fmtDate(a.runs[0]!.createdAt)}`
                  : 'nunca executada'}
              </p>
            </div>
            <Toggle
              checked={a.active}
              onChange={async (v) => {
                await api.patch(`automations/${a.id}`, { active: v })
                await mutate('automations')
              }}
              label={a.active ? 'ativa' : 'inativa'}
            />
          </div>
        ))}
      </Card>
      {toast.node}
    </div>
  )
}

function AuditTab() {
  const { data } = useApi<{
    items: Array<{
      id: string
      action: string
      entityType: string
      entityId: string | null
      actor: string
      createdAt: string
      user: { name: string } | null
    }>
  }>('audit?limit=200')
  return (
    <Card title="Audit log">
      <table className="w-full text-xs">
        <thead className="text-left text-muted">
          <tr>
            <th>Quando</th>
            <th>Ação</th>
            <th>Entidade</th>
            <th>Ator</th>
          </tr>
        </thead>
        <tbody>
          {(data?.items ?? []).map((a) => (
            <tr key={a.id} className="border-t">
              <td className="py-1">{fmtDate(a.createdAt)}</td>
              <td className="font-mono">{a.action}</td>
              <td>
                {a.entityType} {a.entityId?.slice(0, 8)}
              </td>
              <td>{a.user?.name ?? a.actor}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}
