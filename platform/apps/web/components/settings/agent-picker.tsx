'use client'

import { useState } from 'react'
import { mutate } from 'swr'
import { api, useApi } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button, Dialog, Field, Input, Select } from '@/components/ui/primitives'

/** One of the unit's agents. "default" is the main one; each can have its own WhatsApp number. */
export interface UnitAgent {
  profile: string
  agentName: string
  salesMode: 'sdr' | 'closer'
  enabled: boolean
  isDefault: boolean
  whatsapp: { status: string; phone: string | null } | null
}

export const MAIN_AGENT = 'default'

export const agentsKey = (unitId: string | null) => (unitId ? `agents?unitId=${unitId}` : null)

export function useAgents(unitId: string | null): UnitAgent[] {
  const { data } = useApi<{ items: UnitAgent[] }>(agentsKey(unitId))
  return data?.items ?? []
}

/** Query-string piece that points an API call at one agent (nothing for the main one). */
export const profileQuery = (profile: string) =>
  profile === MAIN_AGENT ? '' : `&profile=${encodeURIComponent(profile)}`

const MODE_LABEL = { sdr: 'agenda visitas', closer: 'vende até a matrícula' } as const

/**
 * Chooses which of the unit's agents a screen is about. Hidden while the unit has a single agent
 * and nothing can be created from here.
 */
export function AgentPicker({
  unitId,
  value,
  onChange,
  allowCreate = false,
}: {
  unitId: string | null
  value: string
  onChange: (profile: string) => void
  allowCreate?: boolean
}) {
  const agents = useAgents(unitId)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'sdr' | 'closer'>('closer')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!unitId || (!allowCreate && agents.length < 2)) return null

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const created = await api.post<{ profile: string }>(`agents?unitId=${unitId}`, {
        agentName: name.trim(),
        salesMode: mode,
      })
      await mutate(agentsKey(unitId))
      setOpen(false)
      setName('')
      onChange(created.profile)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-muted">Agente:</span>
      {agents.map((a) => (
        <button
          key={a.profile}
          type="button"
          onClick={() => onChange(a.profile)}
          className={cn(
            'rounded-full border px-3 py-1 text-sm',
            value === a.profile
              ? 'border-brand-600 bg-brand-50 font-medium text-brand-700'
              : 'border-slate-200 text-slate-700 hover:bg-slate-50',
          )}
        >
          {a.agentName}
          <span className="ml-1.5 text-[11px] font-normal text-muted">
            {MODE_LABEL[a.salesMode]}
          </span>
        </button>
      ))}
      {allowCreate && (
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
          + Novo agente
        </Button>
      )}
      <Dialog open={open} onClose={() => setOpen(false)} title="Novo agente">
        <div className="space-y-3">
          <p className="text-sm text-slate-700">
            Cada agente tem o próprio nome, roteiro de vendas e número de WhatsApp. Horários,
            modelos e orientações da visita começam iguais aos do agente principal e podem ser
            ajustados depois.
          </p>
          <Field label="Nome do agente" hint="Como ele se apresenta ao cliente. Ex.: Arthur">
            <Input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label="Modo de venda"
            hint={
              mode === 'closer'
                ? 'Vendedor completo: qualifica, apresenta o curso e o investimento do catálogo e envia o link de pagamento da oferta.'
                : 'SDR: qualifica e agenda a visita presencial, sem citar valores.'
            }
          >
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'sdr' | 'closer')}>
              <option value="closer">Vendedor completo (até a matrícula)</option>
              <option value="sdr">SDR (agendar visita presencial)</option>
            </Select>
          </Field>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button disabled={busy || name.trim().length < 2} onClick={() => void create()}>
              {busy ? 'Criando…' : 'Criar agente'}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}
