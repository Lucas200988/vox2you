export interface Coordinates {
  latitude: number
  longitude: number
}

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)'
const PATTERNS = [
  // Google Maps pin data: ...!3d-15.59!4d-56.09
  new RegExp(`!3d${NUM}!4d${NUM}`),
  // ?q=-15.59,-56.09 · ?query=... · ?ll=... · /search/-15.59,+-56.09
  new RegExp(`[?&/](?:q|query|ll|search)[=/]${NUM},\\s*\\+?${NUM}`),
  // /@-15.59,-56.09,17z
  new RegExp(`@${NUM},${NUM}`),
  // bare "-15.59, -56.09"
  new RegExp(`^\\s*${NUM}\\s*[,;]\\s*${NUM}\\s*$`),
]

/**
 * Reads coordinates typed as "lat, long" or inside a Google Maps link (the long URL, not the
 * maps.app.goo.gl short one, which has no coordinates in it). Null when nothing valid is found.
 */
export function parseCoordinates(input: string | null | undefined): Coordinates | null {
  if (!input) return null
  const text = decodeURIComponent(input.trim().replace(/\+/g, ' '))
  for (const re of PATTERNS) {
    const m = re.exec(text)
    if (!m) continue
    const latitude = Number(m[1])
    const longitude = Number(m[2])
    if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && (latitude || longitude))
      return { latitude, longitude }
  }
  return null
}

export function formatCoordinates(c: {
  latitude: number | null
  longitude: number | null
}): string {
  return c.latitude != null && c.longitude != null ? `${c.latitude}, ${c.longitude}` : ''
}
