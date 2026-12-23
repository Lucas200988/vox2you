'use client'

import { useEffect, useRef, useState } from 'react'
import { mutate } from 'swr'
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCheck,
  FileText,
  Info,
  Mic,
  Paperclip,
  Send,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  User,
  AlertTriangle,
  Ban,
  ShieldCheck,
  Undo2,
  X,
} from 'lucide-react'
import { NON_COMMERCIAL_REASONS, nonCommercialLabel } from './non-commercial'
import { api, useApi } from '@/lib/api'
import { cn, fmtDate } from '@/lib/utils'
import { TOUCH_QUERY, useMedia } from '@/lib/use-media'
import { MAX_VOICE_SECONDS, useVoiceRecorder, type VoiceNote } from '@/lib/voice-recorder'
import type { ConversationDetail, Message } from '@/lib/types'
import { Badge, Button, Select, Textarea, useToast } from '@/components/ui/primitives'
import { AttachmentView, MAX_ATTACHMENT_BYTES, fileSize } from './attachment-view'
import { CopilotPanel } from './copilot-panel'
import { AuditDrawer } from './audit-drawer'

/** 75 → "1:15" */
const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/** Channels with a 24h customer-service window (Meta): outside it only templates (WhatsApp) or a task */
const WINDOWED = ['whatsapp', 'instagram', 'messenger']

export function MessageThread({
  conversationId,
  onBack,
  onShowLead,
}: {
  conversationId: string
  /** Shown while the conversation list is hidden behind the conversation (phones). */
  onBack?: () => void
  /** Shown while the lead column is not on screen. */
  onShowLead?: () => void
}) {
  const { data: conv } = useApi<ConversationDetail>(`conversations/${conversationId}`)
  const { data: msgs } = useApi<{ items: Message[] }>(`conversations/${conversationId}/messages`, {
    refreshInterval: 15000,
  })
  const { data: templates } = useApi<{
    items: Array<{
      name: string
      language: string
      status: string
      body: string | null
      variables: string[]
    }>
  }>('templates')
  const [text, setText] = useState('')
  const [template, setTemplate] = useState('')
  const [vars, setVars] = useState<string[]>([])
  const [sending, setSending] = useState(false)
  // file picked, pasted or dropped, waiting for the send button (the text box is its caption)
  const [attachment, setAttachment] = useState<{ file: File; preview: string | null } | null>(null)
  const [dropping, setDropping] = useState(false)
  const filePicker = useRef<HTMLInputElement>(null)
  const [copilotOpen, setCopilotOpen] = useState(false)
  const [audit, setAudit] = useState<string | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const toast = useToast()
  const touch = useMedia(TOUCH_QUERY)
  // below this width the Copilot opens over the conversation instead of beside it
  const copilotBeside = useMedia('(min-width: 1280px)')

  async function sendVoice(note: VoiceNote) {
    setSending(true)
    try {
      const form = new FormData()
      form.append('voice', 'true')
      form.append('durationSec', note.durationSec.toFixed(1))
      form.append('file', note.blob, 'voz.wav')
      await api.upload(`conversations/${conversationId}/attachments`, form)
    } catch (e) {
      toast.show((e as Error).message, 'err')
    } finally {
      setSending(false)
      void mutate(`conversations/${conversationId}/messages`)
    }
  }
  const recorder = useVoiceRecorder({
    onRecorded: (note) => void sendVoice(note),
    onError: (message) => toast.show(message, 'err'),
  })

  useEffect(() => {
    const preview = attachment?.preview
    return () => {
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [attachment])

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [msgs?.items.length])
  useEffect(() => {
    void api
      .post(`conversations/${conversationId}/read`)
      .then(() => mutate((k) => typeof k === 'string' && k.startsWith('conversations/?')))
  }, [conversationId])

  if (!conv) return <div className="p-6 text-sm text-muted">Carregando…</div>
  const windowOpen = !WINDOWED.includes(conv.channel.kind) || conv.windowRemainingMin > 0
  const isHuman = conv.mode === 'human'
  const approved = (templates?.items ?? []).filter((t) => t.status === 'approved')

  const nonCommercial = conv.contact.nonCommercialReason ?? null

  async function setNonCommercial(reason: string | null) {
    try {
      await api.post(`conversations/${conversationId}/non-commercial`, { reason })
      await mutate(`conversations/${conversationId}`)
      await mutate((k) => typeof k === 'string' && k.startsWith('conversations/?'))
      toast.show(
        reason
          ? `Marcada como não comercial (${nonCommercialLabel(reason)}). A IA não responde mais este contato e ele saiu do funil.`
          : 'Contato de volta ao comercial. A IA voltou a atender.',
      )
    } catch (e) {
      toast.show((e as Error).message, 'err')
    }
  }

  async function setMode(mode: 'ai' | 'human') {
    await api.post(`conversations/${conversationId}/mode`, { mode })
    await mutate(`conversations/${conversationId}`)
    await mutate((k) => typeof k === 'string' && k.startsWith('conversations/?'))
    toast.show(
      mode === 'human'
        ? 'Você assumiu a conversa. A IA está pausada.'
        : 'IA retomou o atendimento com o contexto atual.',
    )
  }

  // free-form sending: a person has the conversation and the 24h window is open
  const canAttach = isHuman && windowOpen && !sending && !recorder.recording

  function attach(file: File | null | undefined) {
    if (!file || !canAttach) return
    if (!file.size) return toast.show('Este arquivo está vazio.', 'err')
    if (file.size > MAX_ATTACHMENT_BYTES)
      return toast.show('Arquivo acima de 16 MB: o WhatsApp não aceita.', 'err')
    setAttachment({
      file,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    })
  }

  async function send() {
    if (sending) return
    setSending(true)
    try {
      if (!windowOpen) {
        if (!template)
          return toast.show('Escolha um template aprovado (janela de 24h fechada).', 'err')
        await api.post(`conversations/${conversationId}/messages`, {
          templateName: template,
          templateVariables: vars,
        })
        setText('')
      } else if (attachment) {
        // WhatsApp has no caption on an audio: what was typed stays in the box
        const caption = attachment.file.type.startsWith('audio/') ? '' : text.trim()
        const form = new FormData()
        if (caption) form.append('caption', caption)
        form.append('file', attachment.file, attachment.file.name)
        await api.upload(`conversations/${conversationId}/attachments`, form)
        setAttachment(null)
        if (caption) setText('')
      } else {
        if (!text.trim()) return
        await api.post(`conversations/${conversationId}/messages`, { text: text.trim() })
        setText('')
      }
      await mutate(`conversations/${conversationId}/messages`)
    } catch (e) {
      toast.show((e as Error).message, 'err')
      // a send the channel refused is in the conversation, marked as failed
      void mutate(`conversations/${conversationId}/messages`)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b bg-white px-2 py-2 sm:px-4">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label="Voltar para as conversas"
            className="rounded-md p-2 text-slate-600 hover:bg-slate-100 lg:hidden"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
        )}
        <div className="min-w-[9rem] flex-1">
          <p className="truncate text-sm font-semibold">
            {conv.contact.name ?? conv.contact.phone}
          </p>
          <p className="truncate text-[11px] text-muted">
            {conv.channel.name} · {conv.contact.phone}{' '}
            {conv.channel.kind === 'whatsapp' &&
              (windowOpen
                ? `· janela: ${Math.floor(conv.windowRemainingMin / 60)}h${conv.windowRemainingMin % 60}m`
                : '· janela 24h fechada')}
          </p>
        </div>
        {/* on a phone these take a row of their own, under the name */}
        <div className="order-last flex w-full items-center gap-2 sm:order-none sm:w-auto">
          {nonCommercial ? (
            <>
              <Badge tone="slate" className="min-w-0">
                <Ban className="h-3 w-3 shrink-0" />{' '}
                <span className="truncate">
                  Não comercial · {nonCommercialLabel(nonCommercial)}
                </span>
              </Badge>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:flex-1"
                onClick={() => setNonCommercial(null)}
              >
                <Undo2 className="h-3.5 w-3.5" /> Voltar para comercial
              </Button>
            </>
          ) : isHuman ? (
            <>
              <Badge tone="amber" className="max-sm:hidden">
                <User className="h-3 w-3" /> {conv.assignee?.name ?? 'Humano'}
              </Badge>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:flex-1"
                onClick={() => setMode('ai')}
              >
                <Bot className="h-3.5 w-3.5" /> Devolver para IA
              </Button>
            </>
          ) : (
            <>
              <Badge tone="brand" className="max-sm:hidden">
                <Bot className="h-3 w-3" /> IA ativa
              </Badge>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:flex-1"
                onClick={() => setMode('human')}
              >
                <User className="h-3.5 w-3.5" /> Assumir conversa
              </Button>
            </>
          )}
          {!nonCommercial && (
            <select
              value=""
              title="Tirar do comercial: a IA para de responder e o contato sai do funil"
              onChange={(e) => e.target.value && void setNonCommercial(e.target.value)}
              className="h-8 min-w-0 rounded-md border bg-white px-2 text-xs text-slate-600 hover:bg-slate-50 max-sm:flex-1"
            >
              <option value="">Não comercial…</option>
              {NON_COMMERCIAL_REASONS.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.label}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={copilotOpen ? 'subtle' : 'ghost'}
            onClick={() => setCopilotOpen((v) => !v)}
            title="Copilot do vendedor"
          >
            <Sparkles className="h-3.5 w-3.5" /> Copilot
          </Button>
          {onShowLead && (
            <Button
              size="sm"
              variant="ghost"
              className="xl:hidden"
              onClick={onShowLead}
              title="Dados do lead: estágio, fatos, responsável e tarefas"
            >
              <Info className="h-3.5 w-3.5" /> Lead
            </Button>
          )}
        </div>
      </header>
      {conv.handoffReason && isHuman && (
        <div className="border-b bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <AlertTriangle className="mr-1 inline h-3.5 w-3.5" /> Transferido pela IA:{' '}
          {conv.handoffReason}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {/* a file dropped anywhere on the conversation is attached */}
        <div
          className="flex min-w-0 flex-1 flex-col"
          onDragOver={(e) => {
            if (!canAttach || !e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            setDropping(true)
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            setDropping(false)
            attach(e.dataTransfer.files[0])
          }}
        >
          <div className="flex-1 space-y-2 overflow-y-auto px-3 py-4 scroll-thin sm:px-4">
            {(msgs?.items ?? []).map((m) => (
              <Bubble
                key={m.id}
                m={m}
                tz={conv.unit.timezone}
                onAudit={() => m.agentRun && setAudit(m.agentRun.id)}
                onFeedback={(rating) =>
                  api
                    .post(`conversations/messages/${m.id}/feedback`, { rating })
                    .then(() => toast.show('Feedback registrado'))
                }
              />
            ))}
            <div ref={bottom} />
          </div>
          <div
            className={cn(
              'border-t bg-white p-3',
              dropping && 'ring-2 ring-inset ring-brand-500/50',
            )}
          >
            {!isHuman && (
              <p className="mb-2 text-[11px] text-muted">
                A IA está respondendo. Para enviar manualmente, assuma a conversa.
              </p>
            )}
            {dropping && (
              <p className="mb-2 text-xs text-brand-700">Solte o arquivo aqui para anexar.</p>
            )}
            {!windowOpen ? (
              <div className="space-y-2">
                <p className="text-xs text-amber-800">
                  Janela de 24h fechada — apenas templates aprovados podem ser enviados.
                </p>
                <Select
                  value={template}
                  onChange={(e) => {
                    setTemplate(e.target.value)
                    const t = approved.find((x) => x.name === e.target.value)
                    setVars(new Array(t?.variables.length ?? 0).fill(''))
                  }}
                >
                  <option value="">Escolha um template…</option>
                  {approved.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name} ({t.language})
                    </option>
                  ))}
                </Select>
                {template && (
                  <p className="rounded-md bg-slate-50 p-2 text-xs text-slate-600">
                    {approved.find((t) => t.name === template)?.body}
                  </p>
                )}
                {vars.map((v, i) => (
                  <input
                    key={i}
                    value={v}
                    onChange={(e) => setVars(vars.map((x, j) => (j === i ? e.target.value : x)))}
                    placeholder={`Variável {{${i + 1}}}`}
                    className="h-8 w-full rounded-md border px-2 text-xs"
                  />
                ))}
                <Button size="sm" onClick={send} disabled={sending || !isHuman}>
                  <Send className="h-3.5 w-3.5" /> Enviar template
                </Button>
              </div>
            ) : recorder.recording ? (
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  className="w-9 shrink-0 px-0"
                  onClick={recorder.cancel}
                  title="Descartar a gravação"
                  aria-label="Descartar a gravação"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
                <p className="flex min-w-0 flex-1 items-center gap-2 text-sm" role="status">
                  <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
                  Gravando {clock(recorder.seconds)}
                  <span className="truncate text-[11px] text-muted">
                    até {MAX_VOICE_SECONDS / 60} min
                  </span>
                </p>
                <Button onClick={recorder.stop} title="Enviar o áudio" aria-label="Enviar o áudio">
                  <Send className="h-4 w-4" />
                </Button>
              </div>
            ) : (
              <>
                {attachment && (
                  <div className="mb-2 flex items-center gap-2 rounded-lg border bg-slate-50 p-2">
                    {attachment.preview ? (
                      // a local preview of the picked file
                      <img
                        src={attachment.preview}
                        alt=""
                        className="h-12 w-12 shrink-0 rounded object-cover"
                      />
                    ) : (
                      <FileText className="h-8 w-8 shrink-0 text-slate-500" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{attachment.file.name}</p>
                      <p className="text-[11px] text-muted">
                        {fileSize(attachment.file.size)}
                        {attachment.file.type.startsWith('audio/') && ' · áudio vai sem legenda'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAttachment(null)}
                      disabled={sending}
                      aria-label="Remover o anexo"
                      title="Remover o anexo"
                      className="rounded-md p-1.5 text-slate-500 hover:bg-slate-200 disabled:opacity-50"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                )}
                {sending && <p className="mb-2 text-[11px] text-muted">Enviando…</p>}
                <div className="flex items-end gap-2">
                  <input
                    ref={filePicker}
                    type="file"
                    hidden
                    onChange={(e) => {
                      attach(e.target.files?.[0])
                      // the same file can be picked again after being removed
                      e.target.value = ''
                    }}
                  />
                  <Button
                    variant="ghost"
                    className="w-9 shrink-0 px-0"
                    disabled={!canAttach}
                    onClick={() => filePicker.current?.click()}
                    title="Anexar foto, vídeo ou documento (até 16 MB)"
                    aria-label="Anexar arquivo"
                  >
                    <Paperclip className="h-4 w-4" />
                  </Button>
                  <Textarea
                    rows={2}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    disabled={!isHuman}
                    placeholder={
                      !isHuman
                        ? 'Assuma a conversa para escrever'
                        : attachment
                          ? 'Legenda (opcional)…'
                          : touch
                            ? 'Escreva sua mensagem…'
                            : 'Escreva sua mensagem… (Enter envia, Shift+Enter quebra linha)'
                    }
                    onPaste={(e) => {
                      // a screenshot or a copied file goes in as an attachment
                      const pasted = e.clipboardData.files[0]
                      if (!pasted || !canAttach) return
                      e.preventDefault()
                      attach(pasted)
                    }}
                    onKeyDown={(e) => {
                      // an on-screen keyboard has no Shift+Enter: there Enter breaks the line and
                      // the button sends
                      if (e.key === 'Enter' && !e.shiftKey && !touch) {
                        e.preventDefault()
                        void send()
                      }
                    }}
                  />
                  {text.trim() || attachment ? (
                    <Button
                      onClick={send}
                      disabled={sending || !isHuman}
                      title="Enviar"
                      aria-label="Enviar"
                    >
                      <Send className="h-4 w-4" />
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => void recorder.start()}
                      disabled={sending || !isHuman}
                      title="Gravar áudio"
                      aria-label="Gravar áudio"
                    >
                      <Mic className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
        {copilotOpen && (
          <CopilotPanel
            conversationId={conversationId}
            onUseDraft={(t) => {
              setText(t)
              // over the conversation it would hide the draft it has just filled in
              if (!copilotBeside) setCopilotOpen(false)
            }}
            onClose={() => setCopilotOpen(false)}
          />
        )}
      </div>
      {audit && <AuditDrawer runId={audit} onClose={() => setAudit(null)} />}
      {toast.node}
    </div>
  )
}

function Bubble({
  m,
  tz,
  onAudit,
  onFeedback,
}: {
  m: Message
  tz: string
  onAudit: () => void
  onFeedback: (rating: 1 | -1) => void
}) {
  const out = m.direction === 'outbound'
  // files the CRM can show: kept in storage, or still fetchable from the channel
  const files = m.attachments.filter((a) => a.storageKey || a.providerMediaId)
  // a photo shows its caption (if any) and what the agent saw in it
  const body =
    m.type === 'image' && m.transcript
      ? [m.text, m.transcript].filter(Boolean).join('\n')
      : (m.text ?? m.transcript ?? (files.length ? null : `[${m.type}]`))
  const StatusIcon =
    m.status === 'read'
      ? CheckCheck
      : m.status === 'delivered'
        ? CheckCheck
        : m.status === 'sent'
          ? Check
          : null
  return (
    <div className={cn('flex', out ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'max-w-[86%] rounded-2xl px-3.5 py-2 text-sm shadow-sm sm:max-w-[72%]',
          out
            ? m.authorType === 'agent'
              ? 'bg-brand-600 text-white'
              : 'bg-slate-800 text-white'
            : 'bg-white',
        )}
      >
        {m.type === 'audio' && (
          <p
            className={cn(
              'mb-1 flex items-center gap-1 text-[11px]',
              out ? 'text-white/80' : 'text-muted',
            )}
          >
            <Mic className="h-3 w-3" />{' '}
            {out ? 'Enviado em áudio' : m.transcript ? 'Áudio transcrito' : 'Áudio'}
          </p>
        )}
        {m.type === 'image' && m.transcript && (
          <p className={cn('mb-1 text-[11px]', out ? 'text-white/80' : 'text-muted')}>
            Foto: o que a agente viu
          </p>
        )}
        {m.type === 'template' && (
          <p className="mb-1 text-[11px] text-white/80">Template: {m.templateName}</p>
        )}
        {files.map((a) => (
          <div key={a.id} className={cn(body && 'mb-1.5')}>
            <AttachmentView a={a} out={out} />
          </div>
        ))}
        {body && <p className="whitespace-pre-wrap break-words">{body}</p>}
        <div
          className={cn(
            'mt-1 flex items-center justify-end gap-2 text-[10px]',
            out ? 'text-white/75' : 'text-muted',
          )}
        >
          {out &&
            (m.authorType === 'agent' ? (
              <span className="inline-flex items-center gap-0.5">
                <Bot className="h-3 w-3" /> IA
              </span>
            ) : (
              <span>{m.authorUser?.name ?? 'Equipe'}</span>
            ))}
          <span>{fmtDate(m.createdAt, { hour: '2-digit', minute: '2-digit' }, tz)}</span>
          {out && StatusIcon && (
            <StatusIcon className={cn('h-3 w-3', m.status === 'read' && 'text-sky-200')} />
          )}
          {out && m.status === 'failed' && (
            <span className="text-red-200">falhou{m.errorTitle ? `: ${m.errorTitle}` : ''}</span>
          )}
        </div>
        {out && m.agentRun && (
          <div className="mt-1 flex items-center gap-1 border-t border-white/20 pt-1 text-[10px] text-white/80">
            <button
              type="button"
              onClick={onAudit}
              className="inline-flex items-center gap-1 hover:text-white"
              title="Ver auditoria da IA"
            >
              <ShieldCheck className="h-3 w-3" /> conf.{' '}
              {m.agentRun.confidence !== null ? Math.round(m.agentRun.confidence * 100) : '—'}% ·{' '}
              {m.agentRun.latencyMs}ms · ${Number(m.agentRun.costUsd).toFixed(4)}
            </button>
            <span className="ml-auto flex gap-1">
              <button
                type="button"
                onClick={() => onFeedback(1)}
                title="Boa resposta"
                className="hover:text-white"
              >
                <ThumbsUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => onFeedback(-1)}
                title="Resposta ruim"
                className="hover:text-white"
              >
                <ThumbsDown className="h-3 w-3" />
              </button>
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
