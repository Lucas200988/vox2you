import 'server-only'
import { cookies, headers } from 'next/headers'

export const API_BASE = (
  process.env.API_INTERNAL_URL ??
  process.env.NEXT_PUBLIC_API_URL ??
  'http://localhost:4000'
).replace(/\/$/, '')

export const ACCESS_COOKIE = 'vox_access'
export const REFRESH_COOKIE = 'vox_refresh'
export const USER_COOKIE = 'vox_user'

export interface Session {
  accessToken: string
  refreshToken: string
  expiresIn: number
  user: {
    id: string
    name: string
    email: string
    role: string
    tenantId: string
    unitIds: string[]
  }
}

const secure = process.env.NODE_ENV === 'production'

export async function setSessionCookies(
  session: Pick<Session, 'accessToken' | 'refreshToken' | 'expiresIn'> & { user?: Session['user'] },
) {
  const store = await cookies()
  store.set(ACCESS_COOKIE, session.accessToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: Math.max(60, session.expiresIn - 5),
  })
  store.set(REFRESH_COOKIE, session.refreshToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: 30 * 24 * 3600,
  })
  if (session.user)
    store.set(
      USER_COOKIE,
      JSON.stringify({
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
        role: session.user.role,
        unitIds: session.user.unitIds,
      }),
      { httpOnly: false, sameSite: 'lax', secure, path: '/', maxAge: 30 * 24 * 3600 },
    )
}

export async function clearSessionCookies() {
  const store = await cookies()
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE, USER_COOKIE]) store.delete(name)
}

type Refreshed = { accessToken: string; refreshToken: string; expiresIn: number }
type RefreshResult = { ok: true; data: Refreshed } | { ok: false; invalid: boolean }

/**
 * A page fires several API calls at once; when the access cookie has just expired each of them would
 * try to rotate the same single-use refresh token, and all but the first would fail. Calls carrying
 * the same refresh token share one rotation (and its result, for a short while).
 */
const refreshes = new Map<string, { result: Promise<RefreshResult>; until: number }>()
const SHARE_REFRESH_MS = 30_000

async function rotate(refresh: string, clientIp: string | null): Promise<RefreshResult> {
  const now = Date.now()
  for (const [k, v] of refreshes) if (v.until < now) refreshes.delete(k)
  const shared = refreshes.get(refresh)
  if (shared) return shared.result
  const result = (async (): Promise<RefreshResult> => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // rate limits apply per person, not to the web container's address
          ...(clientIp ? { 'x-forwarded-for': clientIp } : {}),
        },
        body: JSON.stringify({ refreshToken: refresh }),
        cache: 'no-store',
      })
      if (res.ok) return { ok: true, data: (await res.json()) as Refreshed }
      // 400/401: the token is expired, revoked or already used → the session is over.
      // 429/5xx: a hiccup; keep the cookies and let the next request try again.
      return { ok: false, invalid: res.status === 400 || res.status === 401 }
    } catch {
      return { ok: false, invalid: false }
    }
  })()
  refreshes.set(refresh, { result, until: now + SHARE_REFRESH_MS })
  // only a successful rotation is worth sharing after it settles
  void result.then((r) => {
    if (!r.ok) refreshes.delete(refresh)
  })
  return result
}

/**
 * Returns a valid access token, refreshing with the refresh cookie when needed. When the refresh
 * token is no longer valid the session cookies are cleared (in Route Handlers), so the proxy stops
 * treating the browser as signed in and /login can be shown instead of bouncing back to /inbox.
 */
export async function getAccessToken(): Promise<string | null> {
  const store = await cookies()
  const access = store.get(ACCESS_COOKIE)?.value
  if (access) return access
  const refresh = store.get(REFRESH_COOKIE)?.value
  if (!refresh) return null
  const clientIp = (await headers()).get('x-forwarded-for')?.split(',')[0]?.trim() || null
  const result = await rotate(refresh, clientIp)
  if (!result.ok) {
    if (result.invalid)
      try {
        await clearSessionCookies()
      } catch {
        /* cookies can only be changed in route handlers / server actions */
      }
    return null
  }
  try {
    await setSessionCookies(result.data)
  } catch {
    /* cookies can only be set in route handlers / server actions; reads still work */
  }
  return result.data.accessToken
}
