/** What a file sent from the CRM becomes on WhatsApp, and how a stored file is served back. */

export type OutboundMediaKind = 'image' | 'video' | 'audio' | 'document'

/** WhatsApp refuses photos, videos and audios above 16 MB; documents get the same ceiling here */
export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024

/** WhatsApp's own limit for the text under a photo, video or document */
export const MAX_CAPTION_CHARS = 1024

/** Shown as a photo on any phone. Other image formats (gif, webp, heic, svg…) go as a document. */
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png'])
const VIDEO_TYPES = new Set(['video/mp4', 'video/3gpp'])
/** Played inside the chat. Other audio formats (wav, flac…) go as a document. */
const AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/amr',
])

/** Shown or played by the CRM straight from our own address; anything else is downloaded */
const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/amr',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'video/mp4',
  'video/3gpp',
  'video/webm',
])

const EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/amr': 'amr',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'application/pdf': 'pdf',
}

const DEFAULT_NAME: Record<OutboundMediaKind, string> = {
  image: 'foto',
  video: 'video',
  audio: 'audio',
  document: 'arquivo',
}

const NAME_EXTENSION = /\.([a-z0-9]{1,8})$/i

/** "Audio/OGG; codecs=opus" → "audio/ogg" */
export function baseMimeType(mimeType: string | null | undefined): string {
  return (mimeType ?? '').split(';')[0]!.trim().toLowerCase() || 'application/octet-stream'
}

export function outboundMediaKind(mimeType: string): OutboundMediaKind {
  const type = baseMimeType(mimeType)
  if (IMAGE_TYPES.has(type)) return 'image'
  if (VIDEO_TYPES.has(type)) return 'video'
  if (AUDIO_TYPES.has(type)) return 'audio'
  return 'document'
}

/** Extension of the file's own name, else the usual one for its type */
export function fileExtension(fileName: string | null | undefined, mimeType: string): string {
  const fromName = NAME_EXTENSION.exec(fileName ?? '')?.[1]
  return (fromName ?? EXTENSION[baseMimeType(mimeType)] ?? 'bin').toLowerCase()
}

/**
 * Name the customer sees on a document. Always ends in an extension: the QR-code gateway reads the
 * file type from it.
 */
export function attachmentFileName(
  fileName: string | null | undefined,
  kind: OutboundMediaKind,
  mimeType: string,
): string {
  const clean = (fileName ?? '')
    .replace(/\p{Cc}/gu, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
  const base = clean.replace(NAME_EXTENSION, '').slice(0, 100).trim() || DEFAULT_NAME[kind]
  return `${base}.${fileExtension(clean, mimeType)}`
}

/**
 * How a stored file leaves our address. Photos, audios and videos open in the page; every other
 * type is handed over as a plain download, so nothing a customer sends can run as a page of ours.
 */
export function servedAs(mimeType: string | null | undefined): {
  contentType: string
  inline: boolean
} {
  const type = baseMimeType(mimeType)
  return INLINE_TYPES.has(type)
    ? { contentType: type, inline: true }
    : { contentType: 'application/octet-stream', inline: false }
}

export function contentDisposition(inline: boolean, fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

/**
 * One "bytes=a-b" range of a file of `size` bytes (audio and video players ask for pieces).
 * Null when there is no usable range header: the whole file is sent.
 */
export function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? '').trim())
  if (!m || (!m[1] && !m[2])) return null
  if (size === 0) return 'unsatisfiable'
  // "bytes=-500": the last 500 bytes
  if (!m[1]) {
    const last = Number(m[2])
    return last > 0 ? { start: Math.max(0, size - last), end: size - 1 } : 'unsatisfiable'
  }
  const start = Number(m[1])
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return start >= size || start > end ? 'unsatisfiable' : { start, end }
}

const PREVIEW: Record<string, string> = {
  audio: 'Áudio',
  image: 'Foto',
  video: 'Vídeo',
  document: 'Arquivo',
  sticker: 'Figurinha',
}

/** Line shown in the conversation list for a message that has no text */
export function mediaPreview(type: string, fileName?: string | null): string {
  const label = PREVIEW[type]
  if (!label) return `[${type}]`
  return type === 'document' && fileName ? `${label}: ${fileName}` : label
}
