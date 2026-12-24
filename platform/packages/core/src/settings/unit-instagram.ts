import type { Db, Prisma } from '@vox/db'
import { NotFoundError } from '../errors.js'

/**
 * The unit's Instagram profile: always current, with far more photos and videos than a library the
 * team uploads by hand. The agent points a lead to it when the person wants to see the place and
 * the classes, and in the last follow-up when there is no photo to send. Kept in
 * `Unit.settings.instagram` as the bare handle.
 */

/** Paths of instagram.com that are not a profile */
const NOT_A_PROFILE = new Set([
  'p',
  'reel',
  'reels',
  'tv',
  'stories',
  'explore',
  'accounts',
  'direct',
])
const PROFILE_LINK = /^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([^/?#\s]+)\/?(?:[?#]\S*)?$/i
const HANDLE = /^(?!\.)(?!.*\.\.)[a-z0-9._]{1,30}(?<!\.)$/

/**
 * The handle from what the team typed: "@vox.cuiaba", "vox.cuiaba" or the link of the profile
 * (tracking parameters ignored). Null when it is not a profile: a post, another site, free text.
 */
export function instagramHandle(input: string | null | undefined): string | null {
  const raw = (input ?? '').trim()
  const fromLink = PROFILE_LINK.exec(raw)?.[1]
  const handle = (fromLink ?? raw).replace(/^@/, '').toLowerCase()
  if (!HANDLE.test(handle) || NOT_A_PROFILE.has(handle)) return null
  return handle
}

/** The handle registered for a unit, or null. */
export function readUnitInstagram(settings: unknown): string | null {
  const value = (settings as { instagram?: unknown } | null)?.instagram
  return typeof value === 'string' ? instagramHandle(value) : null
}

/** The link a lead receives. */
export function instagramUrl(handle: string): string {
  return `https://www.instagram.com/${handle}`
}

/** Whether a text already carries the link of this profile (with or without "https://www."). */
export function mentionsInstagram(text: string, handle: string): boolean {
  const escaped = handle.replace(/\./g, '\\.')
  // a longer handle goes on with a letter, a digit, "_" or a dot followed by one of them; a dot
  // that ends the sentence does not
  return new RegExp(`instagram\\.com/${escaped}(?![a-z0-9_]|\\.[a-z0-9_])`, 'i').test(text)
}

/** Registers the profile of a unit, or clears it with null. Other settings are kept as they are. */
export async function saveUnitInstagram(
  db: Db,
  tenantId: string,
  unitId: string,
  handle: string | null,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const unit = await tx.unit.findFirst({
      where: { id: unitId, tenantId },
      select: { settings: true },
    })
    if (!unit) throw new NotFoundError('Unit', unitId)
    const settings: Record<string, unknown> =
      unit.settings && typeof unit.settings === 'object' && !Array.isArray(unit.settings)
        ? { ...(unit.settings as Record<string, unknown>) }
        : {}
    if (handle) settings['instagram'] = handle
    else delete settings['instagram']
    await tx.unit.update({
      where: { id: unitId },
      data: { settings: settings as unknown as Prisma.InputJsonValue },
    })
  })
}
