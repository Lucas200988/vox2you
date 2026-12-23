'use client'

import { useState } from 'react'
import { Download, FileText, FileX } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { MessageAttachment } from '@/lib/types'

/** WhatsApp's own ceiling for photos, videos and audios; the API refuses anything above it */
export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024

export const attachmentUrl = (id: string) => `/api/conversations/attachments/${id}`

export function fileSize(bytes: number | null | undefined): string | null {
  if (!bytes) return null
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`
}

/** The photo, audio, video or document of a message, shown in place like WhatsApp does. */
export function AttachmentView({ a, out }: { a: MessageAttachment; out: boolean }) {
  const [gone, setGone] = useState(false)
  // nothing was kept and there is nowhere to fetch it from
  if (!a.storageKey && !a.providerMediaId) return null
  const url = attachmentUrl(a.id)
  if (gone)
    return (
      <p
        className={cn('flex items-center gap-1 text-[11px]', out ? 'text-white/80' : 'text-muted')}
      >
        <FileX className="h-3.5 w-3.5" /> Arquivo não está mais disponível
      </p>
    )

  if (a.kind === 'image' || a.kind === 'sticker')
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        title="Abrir em tamanho real"
        className="block"
      >
        {/* served by our own API behind the session cookie: not a case for next/image */}
        <img
          src={url}
          alt={a.fileName ?? (a.kind === 'sticker' ? 'Figurinha' : 'Foto')}
          loading="lazy"
          onError={() => setGone(true)}
          className={cn(
            'rounded-lg bg-black/5',
            a.kind === 'sticker' ? 'h-28 w-28 object-contain' : 'h-48 w-64 max-w-full object-cover',
          )}
        />
      </a>
    )

  if (a.kind === 'audio')
    return (
      <audio
        controls
        preload="none"
        src={url}
        onError={() => setGone(true)}
        className="h-10 w-64 max-w-full"
      />
    )

  if (a.kind === 'video')
    return (
      <video
        controls
        preload="metadata"
        src={url}
        onError={() => setGone(true)}
        className="max-h-64 w-64 max-w-full rounded-lg bg-black"
      />
    )

  return (
    <a
      href={`${url}?download=1`}
      title="Baixar o arquivo"
      className={cn(
        'flex w-64 max-w-full items-center gap-2 rounded-lg px-2.5 py-2',
        out ? 'bg-white/15 hover:bg-white/25' : 'bg-slate-100 hover:bg-slate-200',
      )}
    >
      <FileText className="h-5 w-5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{a.fileName ?? 'Arquivo'}</span>
        {fileSize(a.sizeBytes) && (
          <span className={cn('block text-[11px]', out ? 'text-white/75' : 'text-muted')}>
            {fileSize(a.sizeBytes)}
          </span>
        )}
      </span>
      <Download className="h-4 w-4 shrink-0" />
    </a>
  )
}
