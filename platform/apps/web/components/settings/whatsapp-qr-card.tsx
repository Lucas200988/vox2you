'use client'

import { useRef, useState } from 'react'
import { mutate } from 'swr'
import { AlertTriangle, CheckCircle2, QrCode, Smartphone } from 'lucide-react'
import { api, useApi } from '@/lib/api'
import { fmtDate } from '@/lib/utils'
import { Badge, Button, Card, type useToast } from '@/components/ui/primitives'

type QrStatus = 'disabled' | 'not_configured' | 'waiting_qr' | 'connected' | 'disconnected'

interface QrState {
  status: QrStatus
  qr?: string
  phone?: string | null
  profileName?: string | null
  connectedAt?: string | null
  disconnectedAt?: string | null
}

const BADGE: Record<QrStatus, { tone: 'green' | 'amber' | 'red' | 'slate'; label: string }> = {
  connected: { tone: 'green', label: 'conectado' },
  waiting_qr: { tone: 'amber', label: 'aguardando leitura do QR' },
  disconnected: { tone: 'red', label: 'desconectado' },
  not_configured: { tone: 'slate', label: 'não configurado' },
  disabled: { tone: 'slate', label: 'indisponível no servidor' },
}

/** "5565999332741" → "+55 65 99933-2741" */
function fmtPhone(digits?: string | null): string {
  if (!digits) return ''
  const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits)
  return m ? `+55 ${m[1]} ${m[2]}-${m[3]}` : `+${digits}`
}

/**
 * WhatsApp linked by reading a QR code with the unit's phone (Evolution API gateway on the server).
 * While the QR is on screen the status is polled every 3s, so the card flips to "conectado" as soon
 * as the phone reads it.
 */
export function WhatsAppQrCard({
  unitId,
  toast,
  onChanged,
  profile = 'default',
  agentName,
}: {
  unitId: string | null
  toast: ReturnType<typeof useToast>
  onChanged: () => Promise<void>
  /** Which agent answers on this number (the main one when omitted) */
  profile?: string
  /** Shown in the title when the unit has more than one agent */
  agentName?: string
}) {
  const [busy, setBusy] = useState(false)
  const waiting = useRef(false)
  const q = `unitId=${unitId}${profile === 'default' ? '' : `&profile=${encodeURIComponent(profile)}`}`
  const key = unitId ? `whatsapp-qr/status?${q}` : null
  const { data, error } = useApi<QrState>(key, {
    refreshInterval: (latest) => (latest?.status === 'waiting_qr' ? 3000 : 0),
    onSuccess: (latest) => {
      if (latest.status === 'waiting_qr') waiting.current = true
      else if (latest.status === 'connected' && waiting.current) {
        waiting.current = false
        toast.show(
          `WhatsApp ${agentName ? `de ${agentName} ` : ''}conectado: ${fmtPhone(latest.phone)}`,
        )
        void onChanged()
      }
    },
  })

  if (!unitId || data?.status === 'disabled') return null

  const status: QrStatus = data?.status ?? 'not_configured'
  const badge = BADGE[status]

  const run = async (path: 'connect' | 'logout') => {
    setBusy(true)
    try {
      const r = await api.post<QrState>(`whatsapp-qr/${path}?${q}`)
      if (r.status === 'waiting_qr') waiting.current = true
      await mutate(key, r, { revalidate: false })
      if (path === 'logout') toast.show('WhatsApp desconectado deste CRM')
      await onChanged()
    } catch (e) {
      toast.show((e as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <QrCode className="h-4 w-4" /> WhatsApp (QR Code){agentName ? ` · ${agentName}` : ''}
        </span>
      }
      actions={<Badge tone={badge.tone}>{badge.label}</Badge>}
    >
      <div className="space-y-3 text-sm">
        {error && <p className="text-red-600">{(error as Error).message}</p>}

        {status === 'connected' && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              <div>
                <div className="font-medium">
                  Conectado: {fmtPhone(data?.phone)}
                  {data?.profileName ? ` · ${data.profileName}` : ''}
                </div>
                {data?.connectedAt && (
                  <div className="text-xs text-muted">desde {fmtDate(data.connectedAt)}</div>
                )}
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    'Desconectar o WhatsApp deste CRM? O agente para de responder por este número até você ler um novo QR Code. O histórico das conversas é mantido.',
                  )
                )
                  void run('logout')
              }}
            >
              Desconectar
            </Button>
          </div>
        )}

        {status === 'waiting_qr' && (
          <div className="flex flex-wrap items-start gap-4">
            {data?.qr ? (
              // Plain <img>: the QR is a data: URL returned by the gateway
              <img
                src={data.qr}
                alt="QR Code para conectar o WhatsApp"
                className="h-60 w-60 rounded-md border bg-white p-2"
              />
            ) : (
              <div className="flex h-60 w-60 items-center justify-center rounded-md border text-xs text-muted">
                gerando QR Code…
              </div>
            )}
            <div className="max-w-sm space-y-3">
              <ol className="list-decimal space-y-1 pl-5 text-slate-700">
                <li>No celular com o chip da unidade, abra o WhatsApp.</li>
                <li>
                  Toque em <b>⋮ (Android)</b> ou <b>Configurações (iPhone)</b> →{' '}
                  <b>Dispositivos conectados</b> → <b>Conectar dispositivo</b>.
                </li>
                <li>Aponte a câmera para este QR Code.</li>
              </ol>
              <p className="text-xs text-muted">
                O código muda sozinho a cada ~40s; esta tela atualiza automaticamente.
              </p>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run('connect')}>
                Gerar outro QR Code
              </Button>
            </div>
          </div>
        )}

        {(status === 'not_configured' || status === 'disconnected') && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-slate-700">
              <Smartphone className="h-5 w-5 shrink-0 text-slate-400" />
              {status === 'disconnected' ? (
                <span>
                  {data?.phone ? `O número ${fmtPhone(data.phone)}` : 'O WhatsApp'} foi desconectado
                  {data?.disconnectedAt ? ` em ${fmtDate(data.disconnectedAt)}` : ''}. Gere um novo
                  QR Code para reconectar.
                </span>
              ) : (
                <span>
                  {agentName
                    ? `Conecte o número em que ${agentName} vai atender, lendo um QR Code com o celular desse chip.`
                    : 'Conecte um número de WhatsApp lendo um QR Code com o celular da unidade.'}
                </span>
              )}
            </div>
            <Button size="sm" disabled={busy} onClick={() => void run('connect')}>
              {busy ? 'Gerando…' : 'Gerar QR Code'}
            </Button>
          </div>
        )}

        <div className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            Use um <b>chip dedicado</b> à unidade, não o número pessoal. Conexão por QR Code não é a
            API oficial: o WhatsApp pode bloquear números que enviam mensagens em massa ou para quem
            não chamou. Campanhas e templates continuam só pela API oficial da Meta. Se alguém
            responder pelo celular, o agente para de responder naquela conversa.
          </div>
        </div>
      </div>
    </Card>
  )
}
