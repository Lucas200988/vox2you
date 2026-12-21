'use client'

import { useState } from 'react'
import { mutate } from 'swr'
import { Eraser } from 'lucide-react'
import { api } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Button, Dialog, useToast } from '@/components/ui/primitives'

interface ClearResult {
  conversation: { mode: string }
  messages: number
  leadReset: boolean
}

/**
 * Clears the CRM copy of a conversation so the agent starts over with the contact; optionally the
 * lead's progress too. Managers and up (the API checks `inbox:clear`).
 */
export function ClearConversationButton({
  conversationId,
  contactName,
  hasLead,
  label = 'Limpar',
}: {
  conversationId: string
  contactName: string
  hasLead: boolean
  label?: string
}) {
  const { can } = useSession()
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const [resetLead, setResetLead] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!can('manager')) return null

  function close() {
    setOpen(false)
    setResetLead(false)
  }

  async function clear() {
    setBusy(true)
    try {
      const res = await api.post<ClearResult>(`conversations/${conversationId}/clear`, {
        resetLead: hasLead && resetLead,
      })
      await mutate(
        (k) => typeof k === 'string' && (k.startsWith('conversations') || k.startsWith('leads')),
      )
      close()
      toast.show(
        `Conversa limpa: ${res.messages} mensage${res.messages === 1 ? 'm apagada' : 'ns apagadas'}` +
          (res.leadReset ? ' e lead de volta ao início do funil' : '') +
          (res.conversation.mode === 'ai'
            ? '. A IA trata a próxima mensagem como um primeiro contato.'
            : '.'),
      )
    } catch (e) {
      toast.show((e as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setOpen(true)}
        title="Apagar as mensagens desta conversa no CRM para a IA recomeçar"
      >
        <Eraser className="h-3.5 w-3.5" /> {label}
      </Button>
      <Dialog open={open} onClose={close} title="Limpar conversa">
        <div className="space-y-3 text-sm">
          <p>
            Apaga do CRM todas as mensagens da conversa com <b>{contactName}</b> e o que a IA
            guardou dela (resumo, avaliações e follow-ups pendentes). A IA volta a atender e trata a
            próxima mensagem como um primeiro contato.
          </p>
          <p className="text-xs text-muted">
            O histórico continua no WhatsApp do celular e do cliente. Não dá para desfazer.
          </p>
          {hasLead && (
            <label className="flex cursor-pointer gap-2 rounded-lg border p-3">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={resetLead}
                onChange={(e) => setResetLead(e.target.checked)}
              />
              <span>
                <span className="font-medium">Recomeçar o lead do zero</span>
                <span className="block text-xs text-muted">
                  Volta para a primeira etapa do funil e apaga o que a IA anotou sobre ele (dados,
                  pontuação, dor, objetivo, produto de interesse). Agendamentos, tarefas, notas e
                  tags continuam.
                </span>
              </span>
            </label>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" variant="secondary" onClick={close} disabled={busy}>
              Cancelar
            </Button>
            <Button size="sm" variant="danger" onClick={clear} disabled={busy}>
              <Eraser className="h-3.5 w-3.5" /> {busy ? 'Limpando…' : 'Limpar conversa'}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  )
}
