'use client'

import { Suspense, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ConversationList } from '@/components/inbox/conversation-list'
import { MessageThread } from '@/components/inbox/message-thread'
import { LeadPanel } from '@/components/inbox/lead-panel'
import { EmptyState } from '@/components/ui/primitives'

/** From this width up the conversation list stays beside the open conversation. */
const TWO_PANES = '(min-width: 1024px)'

function InboxInner() {
  // The open conversation lives in the address (?c=): a link to it works and, on a phone, the back
  // button returns from the conversation to the list.
  const selected = useSearchParams().get('c')
  const [leadOpen, setLeadOpen] = useState(false)
  const pushed = useRef(false)

  function open(id: string) {
    setLeadOpen(false)
    const url = `/inbox?c=${id}`
    // One pane at a time (phone): opening is a step that "back" undoes. Side by side: switching
    // conversations must not pile up history entries.
    if (!selected && !window.matchMedia(TWO_PANES).matches) {
      pushed.current = true
      window.history.pushState(null, '', url)
    } else window.history.replaceState(null, '', url)
  }

  function backToList() {
    setLeadOpen(false)
    if (pushed.current) {
      pushed.current = false
      window.history.back()
    } else window.history.replaceState(null, '', '/inbox')
  }

  return (
    <div className="flex h-full">
      <div
        className={cn('w-full shrink-0 border-r bg-white lg:block lg:w-80', selected && 'hidden')}
      >
        <ConversationList selected={selected} onSelect={open} />
      </div>
      <div className={cn('min-w-0 flex-1 bg-canvas', !selected && 'hidden lg:block')}>
        {selected ? (
          <MessageThread
            // a draft, a picked file or a recording in progress never follows into another conversation
            key={selected}
            conversationId={selected}
            onBack={backToList}
            onShowLead={() => setLeadOpen(true)}
          />
        ) : (
          <EmptyState
            title="Selecione uma conversa"
            hint="As mensagens chegam em tempo real. A IA responde automaticamente enquanto a conversa estiver em modo IA."
          />
        )}
      </div>
      {/* Lead data: a fixed column on a wide screen; below that, a sheet opened from the conversation */}
      {leadOpen && selected && (
        <button
          type="button"
          aria-label="Fechar dados do lead"
          onClick={() => setLeadOpen(false)}
          className="fixed inset-0 z-30 hidden bg-slate-900/30 sm:block xl:hidden"
        />
      )}
      <div
        className={cn(
          'overflow-y-auto bg-white scroll-thin xl:static xl:block xl:w-80 xl:shrink-0 xl:border-l xl:shadow-none',
          leadOpen && selected
            ? 'fixed inset-y-0 right-0 z-40 w-full shadow-xl sm:w-96 sm:border-l'
            : 'hidden',
        )}
      >
        {selected && (
          <>
            <div className="sticky top-0 z-10 flex items-center justify-between border-b bg-white px-4 py-2 xl:hidden">
              <p className="text-sm font-semibold">Dados do lead</p>
              <button
                type="button"
                aria-label="Fechar"
                onClick={() => setLeadOpen(false)}
                className="rounded-md p-2 text-muted hover:bg-slate-100 hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <LeadPanel conversationId={selected} />
          </>
        )}
      </div>
    </div>
  )
}

export default function InboxPage() {
  return (
    <Suspense>
      <InboxInner />
    </Suspense>
  )
}
