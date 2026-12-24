import { describe, expect, it } from 'vitest'
import {
  instagramHandle,
  instagramUrl,
  mentionsInstagram,
  readUnitInstagram,
} from './unit-instagram.js'

describe('instagramHandle', () => {
  it('reads the handle however the team typed it', () => {
    expect(instagramHandle('@Vox.Teste')).toBe('vox.teste')
    expect(instagramHandle('  vox_teste  ')).toBe('vox_teste')
    expect(instagramHandle('instagram.com/vox.teste')).toBe('vox.teste')
    expect(instagramHandle('https://www.instagram.com/vox.teste/')).toBe('vox.teste')
    expect(instagramHandle('https://www.instagram.com/vox.teste?igsh=abc123&utm_source=qr')).toBe(
      'vox.teste',
    )
  })

  it('refuses what is not a profile', () => {
    expect(instagramHandle('')).toBeNull()
    expect(instagramHandle(null)).toBeNull()
    // a post, a reel, another site, free text
    expect(instagramHandle('https://www.instagram.com/p/C8abcDEF123/')).toBeNull()
    expect(instagramHandle('https://www.instagram.com/reel/C8abcDEF123/')).toBeNull()
    expect(instagramHandle('instagram.com/reels')).toBeNull()
    expect(instagramHandle('https://facebook.com/vox.teste')).toBeNull()
    expect(instagramHandle('nosso perfil')).toBeNull()
    // not a handle Instagram accepts
    expect(instagramHandle('.vox')).toBeNull()
    expect(instagramHandle('vox..teste')).toBeNull()
    expect(instagramHandle('a'.repeat(31))).toBeNull()
  })
})

describe('readUnitInstagram', () => {
  it('reads the handle from the settings of a unit and ignores anything else', () => {
    expect(readUnitInstagram({ instagram: 'vox.teste', media: [] })).toBe('vox.teste')
    expect(readUnitInstagram({ instagram: '@Vox.Teste' })).toBe('vox.teste')
    expect(readUnitInstagram({ instagram: 42 })).toBeNull()
    expect(readUnitInstagram({ instagram: 'https://outro.site/vox' })).toBeNull()
    expect(readUnitInstagram({})).toBeNull()
    expect(readUnitInstagram(null)).toBeNull()
  })
})

describe('instagramUrl and mentionsInstagram', () => {
  it('builds the link a lead receives and recognizes it in a message', () => {
    const url = instagramUrl('vox.teste')
    expect(url).toBe('https://www.instagram.com/vox.teste')
    expect(mentionsInstagram(`Olha como é por aqui:\n${url}`, 'vox.teste')).toBe(true)
    expect(mentionsInstagram('Tem mais em Instagram.com/Vox.Teste.', 'vox.teste')).toBe(true)
    // another profile that only starts the same way, and no link at all
    expect(mentionsInstagram('https://www.instagram.com/vox.teste.oficial', 'vox.teste')).toBe(
      false,
    )
    expect(mentionsInstagram('https://www.instagram.com/voxxteste', 'vox.teste')).toBe(false)
    expect(mentionsInstagram('Segue a gente no Instagram!', 'vox.teste')).toBe(false)
  })
})
