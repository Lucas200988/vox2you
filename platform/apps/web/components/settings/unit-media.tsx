'use client'

import { useRef, useState } from 'react'
import { mutate } from 'swr'
import { api, useApi } from '@/lib/api'
import { Button, Card, Field, Input, useToast } from '@/components/ui/primitives'

interface UnitMediaItem {
  id: string
  kind: 'image' | 'video'
  mimeType: string
  fileName: string
  sizeBytes: number
  description: string | null
  createdAt: string
}

const ACCEPT = 'image/jpeg,image/png,video/mp4'
const MAX_BYTES = 16 * 1024 * 1024

function fmtSize(bytes: number) {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * Real photos and videos of the unit. The agent sends one of them in its last follow-up to a lead
 * that went quiet, with two times for the visit, in place of asking "ainda tem interesse?".
 */
export function UnitMedia({ unitId }: { unitId: string }) {
  const key = `units/${unitId}/media`
  const { data } = useApi<{ items: UnitMediaItem[]; max: number }>(key)
  const picker = useRef<HTMLInputElement>(null)
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const items = data?.items ?? []
  const full = !!data && items.length >= data.max

  const upload = async (file: File | undefined) => {
    if (!file) return
    if (!ACCEPT.split(',').includes(file.type))
      return toast.show('Envie uma foto (JPG ou PNG) ou um vídeo (MP4)', 'err')
    if (file.size > MAX_BYTES)
      return toast.show('Arquivo acima de 16 MB: o WhatsApp não aceita', 'err')
    setBusy(true)
    try {
      const form = new FormData()
      // text fields go before the file
      form.append('description', description.trim())
      form.append('file', file)
      await api.upload(key, form)
      setDescription('')
      await mutate(key)
      toast.show('Arquivo adicionado')
    } catch (e) {
      toast.show((e as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title="Fotos e vídeos da unidade">
      <p className="text-sm text-muted">
        Quando um lead para de responder, a última retomada do agente leva uma foto ou um vídeo real
        daqui, com dois horários para a visita, no lugar de perguntar de novo se a pessoa ainda tem
        interesse. Sem nenhum arquivo, a retomada vai só com o texto.
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
        <Field
          label="O que aparece no próximo arquivo (opcional)"
          hint="Ex.: turma do Academy em aula, na sala principal. O agente não vê a imagem: ele escreve a legenda a partir desta descrição."
        >
          <Input
            value={description}
            maxLength={160}
            placeholder="Descreva em uma frase"
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <div>
          <input
            ref={picker}
            type="file"
            accept={ACCEPT}
            hidden
            onChange={(e) => {
              void upload(e.target.files?.[0])
              // the same file can be picked again after being removed
              e.target.value = ''
            }}
          />
          <Button disabled={busy || full || !data} onClick={() => picker.current?.click()}>
            {busy ? 'Enviando…' : 'Adicionar foto ou vídeo'}
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted">
        JPG, PNG ou MP4, até 16 MB cada.{' '}
        {data ? `${items.length} de ${data.max} arquivos.` : 'Carregando…'}
        {full ? ' Remova um para adicionar outro.' : ''}
      </p>
      {items.length > 0 && (
        <ul className="mt-3 grid gap-3 sm:grid-cols-2 md:grid-cols-3">
          {items.map((m) => (
            <li key={m.id} className="overflow-hidden rounded-lg border">
              {m.kind === 'image' ? (
                // served by our own API behind the session cookie: not a case for next/image
                <img
                  src={`/api/${key}/${m.id}/file`}
                  alt={m.description ?? m.fileName}
                  loading="lazy"
                  className="h-40 w-full bg-black/5 object-cover"
                />
              ) : (
                <video
                  controls
                  preload="metadata"
                  src={`/api/${key}/${m.id}/file`}
                  className="h-40 w-full bg-black"
                />
              )}
              <div className="space-y-1 p-2">
                <p className="truncate text-sm" title={m.description ?? m.fileName}>
                  {m.description ?? m.fileName}
                </p>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted">
                    {m.kind === 'video' ? 'Vídeo' : 'Foto'} · {fmtSize(m.sizeBytes)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      try {
                        await api.del(`${key}/${m.id}`)
                        await mutate(key)
                        toast.show('Arquivo removido')
                      } catch (e) {
                        toast.show((e as Error).message, 'err')
                      }
                    }}
                  >
                    Remover
                  </Button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {toast.node}
    </Card>
  )
}
