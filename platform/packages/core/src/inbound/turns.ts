/**
 * Several messages in a row are one turn. Someone who writes "oi", "tudo bem?" and "queria saber do
 * curso" expects one answer after the last message, not three answers written side by side. Each
 * message joins its conversation's open turn as it arrives; once the customer has been quiet for a
 * moment, the last message answers for all of them and the earlier ones step aside.
 *
 * Kept in memory: the messages themselves are already saved, and this only decides which of them
 * answers. A second process would group just what it received itself, as before this existed.
 */

/** How long the customer has to stay quiet before the answer starts */
export const TURN_QUIET_MS = 8000

export interface TurnPart {
  messageId: string
  /** What the message says once it was read: a transcript or a photo description takes a while */
  text: Promise<string>
  /** Follow-ups this message put on hold when it arrived */
  heldFollowUpIds: string[]
}

export interface Turn {
  /** Every message of the turn as one text, in the order they arrived */
  text: string
  messageIds: string[]
  heldFollowUpIds: string[]
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class TurnBuffer {
  private readonly open = new Map<string, TurnPart[]>()
  private readonly answering = new Map<string, Promise<void>>()

  constructor(private readonly sleep: (ms: number) => Promise<void> = wait) {}

  /**
   * Adds a saved message to its conversation's turn and waits for the customer to stop writing.
   * The last message to arrive runs `answer` with the whole turn; the ones before it get null.
   * One answer at a time per conversation: the next one starts when the previous one has gone out,
   * so it reads what was just said, and takes along whatever arrived in the meantime.
   */
  async take<T>(
    conversationId: string,
    part: TurnPart,
    quietMs: number,
    answer: (turn: Turn) => Promise<T>,
  ): Promise<T | null> {
    const parts = this.open.get(conversationId) ?? []
    parts.push(part)
    this.open.set(conversationId, parts)
    await this.sleep(quietMs)
    for (;;) {
      const turn = this.open.get(conversationId)
      // a later message answers for this one, or already did
      if (!turn || turn[turn.length - 1] !== part) return null
      const busy = this.answering.get(conversationId)
      if (!busy) {
        this.open.delete(conversationId)
        return this.run(conversationId, turn, answer)
      }
      await busy
    }
  }

  private async run<T>(
    conversationId: string,
    parts: TurnPart[],
    answer: (turn: Turn) => Promise<T>,
  ): Promise<T> {
    const work = (async () => {
      // an earlier message may still be on its way through transcription
      const texts = await Promise.all(parts.map((p) => p.text.catch(() => '')))
      return answer({
        text: texts
          .map((t) => t.trim())
          .filter(Boolean)
          .join('\n'),
        messageIds: parts.map((p) => p.messageId),
        heldFollowUpIds: [...new Set(parts.flatMap((p) => p.heldFollowUpIds))],
      })
    })()
    const done = work.then(
      () => undefined,
      () => undefined,
    )
    this.answering.set(conversationId, done)
    try {
      return await work
    } finally {
      if (this.answering.get(conversationId) === done) this.answering.delete(conversationId)
    }
  }
}
