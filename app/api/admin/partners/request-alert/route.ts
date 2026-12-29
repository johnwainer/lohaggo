import { NextRequest, NextResponse } from 'next/server'
import { auditAdminAction, requireAdmin } from '@/lib/admin-utils'
import { sendRequestAlert } from '@/lib/partners/request-alert'

export const maxDuration = 60

const ROUTE = '/api/admin/partners/request-alert'

/**
 * Warns every verified, active, available partner that requests are arriving (WhatsApp template, app, push, email and
 * SMS). `dryRun` only counts. Call again while `done` is false: nobody is told twice in 12 h.
 */
export async function POST(request: NextRequest) {
  const admin = await requireAdmin()
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await request.json().catch(() => ({}))
  const channels = Array.isArray(body.channels) ? body.channels.filter((c: unknown): c is 'whatsapp' | 'rest' => c === 'whatsapp' || c === 'rest') : undefined
  const result = await sendRequestAlert({ limit: Number(body.limit) || undefined, dryRun: body.dryRun === true, channels })

  if (!body.dryRun) {
    await auditAdminAction({
      actorId: admin.id, actorEmail: admin.email, action: 'PARTNER_REQUEST_ALERT_SENT', entityType: 'PartnerProfile', route: ROUTE, details: JSON.stringify(result),
    }).catch(() => {})
  }
  return NextResponse.json(result)
}
