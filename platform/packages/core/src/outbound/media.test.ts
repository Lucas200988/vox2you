import { describe, expect, it } from 'vitest'
import {
  attachmentFileName,
  baseMimeType,
  byteRange,
  contentDisposition,
  fileExtension,
  mediaPreview,
  outboundMediaKind,
  servedAs,
} from './media.js'

describe('outboundMediaKind', () => {
  it('sends photos, videos and audios WhatsApp plays as such', () => {
    expect(outboundMediaKind('image/jpeg')).toBe('image')
    expect(outboundMediaKind('IMAGE/PNG')).toBe('image')
    expect(outboundMediaKind('video/mp4')).toBe('video')
    expect(outboundMediaKind('audio/mpeg')).toBe('audio')
    expect(outboundMediaKind('audio/ogg; codecs=opus')).toBe('audio')
  })

  it('sends everything else as a document', () => {
    for (const type of [
      'application/pdf',
      'image/gif',
      'image/webp',
      'image/svg+xml',
      'video/quicktime',
      'audio/wav',
      'text/html',
      '',
    ])
      expect(outboundMediaKind(type), type).toBe('document')
  })
})

describe('attachmentFileName', () => {
  it('keeps the name the consultant chose', () => {
    expect(attachmentFileName('Contrato Vox.pdf', 'document', 'application/pdf')).toBe(
      'Contrato Vox.pdf',
    )
  })

  it('always ends in an extension', () => {
    expect(attachmentFileName('', 'image', 'image/jpeg')).toBe('foto.jpg')
    expect(attachmentFileName(undefined, 'document', 'application/zip')).toBe('arquivo.bin')
    expect(attachmentFileName('tabela de preços', 'document', 'application/pdf')).toBe(
      'tabela de preços.pdf',
    )
  })

  it('drops path separators and control characters', () => {
    expect(attachmentFileName('..\\..\\etc/passwd\u0000.PDF', 'document', 'application/pdf')).toBe(
      '.._.._etc_passwd.pdf',
    )
  })

  it('cuts a very long name but keeps its extension', () => {
    const name = attachmentFileName(`${'a'.repeat(300)}.docx`, 'document', 'application/msword')
    expect(name).toBe(`${'a'.repeat(100)}.docx`)
  })
})

describe('fileExtension', () => {
  it('prefers the name, then the type', () => {
    expect(fileExtension('nota.XLSX', 'application/octet-stream')).toBe('xlsx')
    expect(fileExtension(null, 'audio/ogg; codecs=opus')).toBe('ogg')
    expect(fileExtension('sem-extensao', 'application/x-unknown')).toBe('bin')
  })
})

describe('servedAs', () => {
  it('opens photos, audios and videos in the page', () => {
    expect(servedAs('image/jpeg')).toEqual({ contentType: 'image/jpeg', inline: true })
    expect(servedAs('audio/ogg; codecs=opus')).toEqual({ contentType: 'audio/ogg', inline: true })
    expect(servedAs('video/mp4')).toEqual({ contentType: 'video/mp4', inline: true })
  })

  it('hands over anything a browser could run as a plain download', () => {
    for (const type of ['text/html', 'image/svg+xml', 'application/pdf', 'text/javascript', null])
      expect(servedAs(type), String(type)).toEqual({
        contentType: 'application/octet-stream',
        inline: false,
      })
  })
})

describe('contentDisposition', () => {
  it('carries the accented name and a plain fallback', () => {
    expect(contentDisposition(false, 'proposta "nova" ção.pdf')).toBe(
      `attachment; filename="proposta _nova_ __o.pdf"; filename*=UTF-8''proposta%20%22nova%22%20%C3%A7%C3%A3o.pdf`,
    )
    expect(contentDisposition(true, 'foto.jpg')).toMatch(/^inline; /)
  })
})

describe('byteRange', () => {
  it('reads the piece a player asked for', () => {
    expect(byteRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 })
    expect(byteRange('bytes=10-', 100)).toEqual({ start: 10, end: 99 })
    expect(byteRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(byteRange('bytes=-20', 100)).toEqual({ start: 80, end: 99 })
  })

  it('sends the whole file when there is no usable range', () => {
    expect(byteRange(undefined, 100)).toBeNull()
    expect(byteRange('bytes=0-1,5-9', 100)).toBeNull()
    expect(byteRange('items=0-1', 100)).toBeNull()
  })

  it('refuses a range outside the file', () => {
    expect(byteRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(byteRange('bytes=50-10', 100)).toBe('unsatisfiable')
    expect(byteRange('bytes=0-', 0)).toBe('unsatisfiable')
  })
})

describe('mediaPreview', () => {
  it('names what was sent when the message has no text', () => {
    expect(mediaPreview('audio')).toBe('Áudio')
    expect(mediaPreview('image')).toBe('Foto')
    expect(mediaPreview('document', 'contrato.pdf')).toBe('Arquivo: contrato.pdf')
    expect(mediaPreview('document')).toBe('Arquivo')
    expect(mediaPreview('location')).toBe('[location]')
  })
})

describe('baseMimeType', () => {
  it('drops parameters and falls back to a generic type', () => {
    expect(baseMimeType('Audio/OGG; codecs=opus')).toBe('audio/ogg')
    expect(baseMimeType(undefined)).toBe('application/octet-stream')
  })
})
