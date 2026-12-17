import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-utils'
import { getMessagingProviderRuntimeConfig } from '@/lib/messaging/provider-config'

export const maxDuration = 60

/**
 * Superadmin, read only: the inbound messages Twilio logged since a date (default 3 days), to see what the webhook
 * missed. ?since=2026-11-30&limit=200
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin()
  if (!admin?.isSuperAdmin) return NextResponse.json({ error: 'Solo un superadmin puede hacer esto' }, { status: 403 })
  const conf = (await getMessagingProviderRuntimeConfig()).twilio?.config
  if (!conf?.accountSid || !conf?.authToken) return NextResponse.json({ error: 'Twilio no está configurado' }, { status: 400 })
  const since = request.nextUrl.searchParams.get('since')
  const date = since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10)
  const limit = Math.min(1000, Math.max(1, Number(request.nextUrl.searchParams.get('limit')) || 200))
  const auth = `Basic ${Buffer.from(`${conf.accountSid}:${conf.authToken}`).toString('base64')}`
  const out: Array<{ sid: string; from: string; to: string; status: string; dateSent: string | null; body: string; numMedia: string; errorCode: number | null }> = []
  let url: string | null = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(conf.accountSid)}/Messages.json?DateSent%3E=${date}&PageSize=100`
  while (url && out.length < limit) {
    const res: Response = await fetch(url, { headers: { Authorization: auth }, signal: AbortSignal.timeout(20_000) })
    const data = (await res.json().catch(() => ({}))) as { messages?: Array<Record<string, unknown>>; next_page_uri?: string | null; message?: string }
    if (!res.ok) return NextResponse.json({ error: data.message || `Twilio respondió ${res.status}` }, { status: 502 })
    for (const m of data.messages ?? []) {
      if (!String(m.direction ?? '').startsWith('inbound')) continue
      out.push({ sid: String(m.sid), from: String(m.from), to: String(m.to), status: String(m.status), dateSent: m.date_sent ? String(m.date_sent) : null, body: String(m.body ?? '').slice(0, 300), numMedia: String(m.num_media ?? '0'), errorCode: typeof m.error_code === 'number' ? m.error_code : null })
    }
    url = data.next_page_uri ? `https://api.twilio.com${data.next_page_uri}` : null
  }
  return NextResponse.json({ since: date, count: out.length, messages: out })
}
