import { NextResponse, type NextRequest } from 'next/server'
import { API_BASE, getAccessToken } from '@/lib/server/api'

/**
 * BFF proxy: /api/<path> → ${API}/api/v1/<path> with the Bearer token from the httpOnly cookie.
 * Keeps tokens out of the browser and the web app on a single origin.
 */
async function forward(request: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params
  const token = await getAccessToken()
  if (!token)
    return NextResponse.json({ error: 'unauthorized', message: 'Sessão expirada' }, { status: 401 })
  const target = `${API_BASE}/api/v1/${path.join('/')}${request.nextUrl.search}`
  const headers = new Headers()
  headers.set('authorization', `Bearer ${token}`)
  const contentType = request.headers.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  // audio and video players ask for a file in pieces
  const range = request.headers.get('range')
  if (range) headers.set('range', range)
  const method = request.method
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const body = hasBody ? await request.arrayBuffer() : undefined
  const upstream = await fetch(target, {
    method,
    headers,
    body: body && body.byteLength ? body : undefined,
    cache: 'no-store',
    redirect: 'manual',
  })
  const resHeaders = new Headers()
  for (const name of PASSED_ON) {
    const value = upstream.headers.get(name)
    if (value) resHeaders.set(name, value)
  }
  // a file (photo, audio, document): the player needs its size to seek
  const length = upstream.headers.get('content-length')
  if (length && upstream.headers.has('accept-ranges') && !upstream.headers.has('content-encoding'))
    resHeaders.set('content-length', length)
  return new NextResponse(upstream.body, { status: upstream.status, headers: resHeaders })
}

/** Response headers of the API the browser needs: the type, and how a file may be opened and cached */
const PASSED_ON = [
  'content-type',
  'content-disposition',
  'content-security-policy',
  'x-content-type-options',
  'cache-control',
  'accept-ranges',
  'content-range',
]

export const GET = forward
export const POST = forward
export const PUT = forward
export const PATCH = forward
export const DELETE = forward
