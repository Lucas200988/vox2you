/**
 * How the agent's replies reach the customer on WhatsApp: "typing…" for about as long as a person
 * takes, and a reply in two short messages instead of one block. Only the delivery changes: the
 * conversation memory joins the messages of one reply back together (joinBubbles), so everything
 * that reads the history still sees one reply per turn.
 */

const MIN_TYPING_MS = 2500
const MAX_TYPING_MS = 15000

/** "typing…" before a message of this size */
export function typingMs(text: string): number {
  const ms = 1500 + text.trim().length * 55
  return Math.round(Math.min(MAX_TYPING_MS, Math.max(MIN_TYPING_MS, ms)))
}

/** Below this a reply goes out whole, unless the agent itself wrote it in two paragraphs */
const MIN_SPLIT_CHARS = 90
/** Neither message of a reply split at a sentence is shorter than this */
const MIN_PART_CHARS = 25

/** A dot that does not end the sentence: "Av. Brasil", "Dr. Paulo", "1. Academy" */
const NOT_A_SENTENCE_END =
  /(?:^|[\s(])(?:av|r|dr|dra|sr|sra|prof|profa|n|tel|ex|obs|etc|aprox|min|max|pag|vs)\.$|(?:^|\n)\s*\d{1,2}\.$/i

/**
 * The reply as the messages that go out: one, or two. A blank line written by the agent is where
 * it breaks. Without one, a longer reply breaks at a sentence: before its closing question, or
 * else near the middle. Never more than two, never inside a sentence.
 */
export function splitBubbles(reply: string): string[] {
  const text = reply.trim()
  if (!text) return []
  const paragraph = /\n[ \t]*\n\s*/.exec(text)
  if (paragraph) {
    const head = text.slice(0, paragraph.index).trim()
    const tail = text.slice(paragraph.index + paragraph[0].length).trim()
    return head && tail ? [head, tail] : [text]
  }
  if (text.length < MIN_SPLIT_CHARS) return [text]

  // where a sentence ends and another begins
  const cuts: number[] = []
  const boundary = /[.!?…]+(\s+)(?=\S)|(\n+)(?=\S)/g
  for (let m = boundary.exec(text); m; m = boundary.exec(text)) {
    const end = m.index + m[0].length - (m[1] ?? m[2] ?? '').length
    const head = text.slice(0, end)
    if (NOT_A_SENTENCE_END.test(head)) continue
    if (head.trim().length >= MIN_PART_CHARS && text.slice(end).trim().length >= MIN_PART_CHARS)
      cuts.push(end)
  }
  if (!cuts.length) return [text]
  const middle = text.length / 2
  const nearest = cuts.reduce((a, b) => (Math.abs(b - middle) < Math.abs(a - middle) ? b : a))
  // a reply that closes with a question sends the question on its own
  const cut = /\?\s*$/.test(text) ? cuts[cuts.length - 1]! : nearest
  return [text.slice(0, cut).trim(), text.slice(cut).trim()]
}

interface BubbleRow {
  direction: string
  authorType: string
  type: string
  text: string
  agentRunId: string | null
}

/**
 * The messages of one reply (same agent run, sent one after the other) as a single entry again,
 * in the order given. Whatever is not a text of the agent stays as it is.
 */
export function joinBubbles<T extends BubbleRow>(rows: T[]): T[] {
  const out: T[] = []
  for (const row of rows) {
    const last = out[out.length - 1]
    const bubble = (r: BubbleRow) =>
      r.direction === 'outbound' && r.authorType === 'agent' && r.type === 'text'
    if (last && row.agentRunId && last.agentRunId === row.agentRunId && bubble(last) && bubble(row))
      out[out.length - 1] = { ...last, text: `${last.text}\n\n${row.text}` }
    else out.push(row)
  }
  return out
}

/** A stable number in [0, 1) for a seed: the same lead always gets the same offset */
export function seededUnit(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) / 4294967296
}
