import type { RealtimePublisher } from '../jobs/types.js'
import { isSessionWindowOpen } from '../window/policy.js'
import { AgentOrchestrator } from './orchestrator.js'
import type { AgentDeps, AgentRunResult } from './types.js'

export interface WaitingMessage {
  id: string
  direction: string
  type: string
  status: string
  text: string | null
  transcript: string | null
}

/**
 * What the customer wrote after the last message that reached them, oldest first: nobody has
 * answered it yet. `newestFirst` is the end of the conversation, newest message first.
 */
export function waitingMessages<T extends WaitingMessage>(newestFirst: T[]): T[] {
  const waiting: T[] = []
  for (const m of newestFirst) {
    if (m.direction === 'inbound') {
      // a reaction asks for no answer
      if (m.type !== 'reaction') waiting.push(m)
    } else if (m.status !== 'failed') break
  }
  return waiting.reverse()
}

/** A stored message as the agent reads it: the wording the inbound processor uses on arrival. */
export function waitingText(m: WaitingMessage): string {
  const text = m.text?.trim() ?? ''
  const heard = m.transcript?.trim() ?? ''
  if (m.type === 'image')
    return heard
      ? `${text ? `${text}\n` : ''}[cliente enviou uma foto: ${heard}]`
      : text || '[cliente enviou uma imagem]'
  if (m.type === 'audio' || m.type === 'video') return heard || text || '[mensagem sem texto]'
  if (text) return text
  if (m.type === 'document') return '[cliente enviou um documento]'
  if (m.type === 'location') return '[cliente enviou uma localização]'
  return '[mensagem sem texto]'
}

export type ResumeResult =
  | {
      resumed: false
      reason: 'missing' | 'not_ai' | 'window_closed' | 'nothing_waiting' | 'already_answered'
    }
  | { resumed: true; run: AgentRunResult }

/** A run still "running" after this long is taken for dead: the agent answers in seconds */
const RUN_IN_FLIGHT_MS = 3 * 60_000
/** How far back the end of the conversation is read to find what is waiting */
const TAIL = 12

/**
 * Handing a conversation back to the agent only changes who answers from then on. What the
 * customer wrote while a person had it got no answer from the agent, and none would come until the
 * customer wrote again. This answers it right when the conversation is handed back.
 */
export class HandBackResumer {
  private readonly orchestrator: AgentOrchestrator

  constructor(
    private readonly deps: AgentDeps,
    private readonly realtime?: RealtimePublisher,
  ) {
    this.orchestrator = new AgentOrchestrator(deps)
  }

  async resume(conversationId: string): Promise<ResumeResult> {
    const { db } = this.deps
    const conversation = await db.conversation.findUnique({
      where: { id: conversationId },
      select: {
        tenantId: true,
        unitId: true,
        leadId: true,
        mode: true,
        lastInboundAt: true,
        channel: { select: { kind: true } },
      },
    })
    if (!conversation) return { resumed: false, reason: 'missing' }
    // taken over again in the meantime
    if (conversation.mode !== 'ai') return { resumed: false, reason: 'not_ai' }
    if (!isSessionWindowOpen(conversation.channel.kind, conversation.lastInboundAt))
      return { resumed: false, reason: 'window_closed' }

    const tail = await db.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: TAIL,
      select: { id: true, direction: true, type: true, status: true, text: true, transcript: true },
    })
    const waiting = waitingMessages(tail)
    const last = waiting.at(-1)
    if (!last) return { resumed: false, reason: 'nothing_waiting' }

    // the customer wrote again right at the hand-back and that message is being answered, or this
    // is the same hand-back delivered twice
    const answered = await db.agentRun.findFirst({
      where: {
        conversationId,
        inboundMessageId: last.id,
        kind: 'reply',
        OR: [
          { status: 'running', createdAt: { gt: new Date(Date.now() - RUN_IN_FLIGHT_MS) } },
          { status: 'completed', decision: { not: 'silent' } },
        ],
      },
      select: { id: true },
    })
    if (answered) return { resumed: false, reason: 'already_answered' }

    const { tenantId, unitId } = conversation
    const leadId = conversation.leadId ?? undefined
    const run = await this.orchestrator.run({
      tenantId,
      unitId,
      conversationId,
      inboundMessageId: last.id,
      text: waiting.map(waitingText).join('\n'),
      kind: 'reply',
    })
    const at = new Date().toISOString()
    await this.realtime?.publish({
      type: 'agent.run',
      tenantId,
      unitId,
      conversationId,
      leadId,
      payload: {
        runId: run.runId,
        decision: run.decision,
        reply: run.reply,
        outboundMessageId: run.outboundMessageId,
        score: run.score,
        stage: run.stage,
      },
      at,
    })
    if (run.decision === 'handoff')
      await this.realtime?.publish({
        type: 'handoff',
        tenantId,
        unitId,
        conversationId,
        leadId,
        payload: { reason: run.handoffReason },
        at,
      })
    return { resumed: true, run }
  }
}
