import { describe, expect, it } from 'vitest'
import { formatCoordinates, parseCoordinates } from './geo.js'

describe('parseCoordinates', () => {
  it('reads "lat, long" as copied from Google Maps', () => {
    expect(parseCoordinates('-15.598912, -56.094876')).toEqual({
      latitude: -15.598912,
      longitude: -56.094876,
    })
  })

  it('reads the coordinates inside a Google Maps link', () => {
    expect(
      parseCoordinates(
        'https://www.google.com/maps/place/VOX/@-15.5989,-56.0948,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d-15.598912!4d-56.094876',
      ),
    ).toEqual({ latitude: -15.598912, longitude: -56.094876 })
    expect(parseCoordinates('https://maps.google.com/?q=-15.6,-56.1')).toEqual({
      latitude: -15.6,
      longitude: -56.1,
    })
    expect(parseCoordinates('https://www.google.com/maps/@-15.6,-56.1,15z')).toEqual({
      latitude: -15.6,
      longitude: -56.1,
    })
  })

  it('rejects text without valid coordinates', () => {
    expect(parseCoordinates('https://maps.app.goo.gl/abc123')).toBeNull()
    expect(parseCoordinates('Av. Historiador Rubens de Mendonça, 1000')).toBeNull()
    expect(parseCoordinates('200, 10')).toBeNull()
    expect(parseCoordinates('')).toBeNull()
  })

  it('formats stored coordinates back for the form', () => {
    expect(formatCoordinates({ latitude: -15.6, longitude: -56.1 })).toBe('-15.6, -56.1')
    expect(formatCoordinates({ latitude: null, longitude: null })).toBe('')
  })
})
