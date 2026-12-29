import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { createNotification } from '@/lib/notifications/notificationService'
import { WA } from '@/lib/messaging/wa-specs'
import { sendWaToUser } from '@/lib/messaging/wa-send'

const logger = createLogger('partner-request-alert')

export const REQUEST_ALERT_CAMPAIGN = 'request-alert'
const REPEAT_AFTER_MS = 12 * 3600_000

export const REQUEST_ALERT_TITLE = 'Están llegando solicitudes: responde rápido'
export const REQUEST_ALERT_TEXT = 'Hoy están llegando solicitudes de clientes a tu cuenta de LoHaggo y las propuestas se las lleva quien responde primero. Cuando te llegue un aviso, ábrelo y toca «Proponer por aquí», o entra a Oportunidades en lohaggo.com/partner. Si no puedes entrar, escríbenos por WhatsApp al +57 333 750 7792 y te ayudamos.'

/**
 * Verified, active partners that offer at least one active service and are available, one account per phone (the
 * verified one: a person with two accounts must not get every message twice).
 */
export async function requestAlertRecipients() {
  const rows = await prisma.partnerProfile.findMany({
    where: { verified: true, isActive: true, isAvailable: true, services: { some: { active: true } }, user: { isActive: true, role: 'PARTNER' } },
    select: { id: true, userId: true, user: { select: { name: true, phone: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const seen = new Set<string>()
  return rows.filter((r) => {
    const key = r.user.phone ?? r.userId
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Tells every active partner, on every channel, that requests are arriving. WhatsApp goes by template C53; the app,
 * push, email and SMS by one critical notification (it respects STOP). A partner already told in the last 12 h is skipped.
 */
export async function sendRequestAlert(opts: { limit?: number; dryRun?: boolean; channels?: Array<'whatsapp' | 'rest'>; now?: Date } = {}) {
  const now = opts.now ?? new Date()
  const limit = Math.min(Math.max(opts.limit ?? 120, 1), 300)
  const channels = opts.channels ?? ['whatsapp', 'rest']
  const recipients = await requestAlertRecipients()
  if (opts.dryRun) return { eligible: recipients.length, rest: 0, whatsapp: 0, skipped: {} as Record<string, number>, failed: 0, done: true }

  const since = new Date(now.getTime() - REPEAT_AFTER_MS)
  const told = new Set((await prisma.notification.findMany({
    where: { type: 'NEW_SERVICE_REQUEST', createdAt: { gte: since }, data: { contains: `"campaign":"${REQUEST_ALERT_CAMPAIGN}"` } },
    select: { userId: true },
  })).map((n) => n.userId))

  const started = Date.now()
  let rest = 0
  let whatsapp = 0
  let failed = 0
  let handled = 0
  let done = true
  const skipped: Record<string, number> = {}
  for (const p of recipients) {
    if (handled >= limit || Date.now() - started > 50_000) { done = false; break }
    handled++
    try {
      if (channels.includes('rest')) {
        if (told.has(p.userId)) skipped.already_told = (skipped.already_told ?? 0) + 1
        else {
          await createNotification({
            userId: p.userId,
            type: 'NEW_SERVICE_REQUEST',
            title: REQUEST_ALERT_TITLE,
            message: REQUEST_ALERT_TEXT,
            data: { campaign: REQUEST_ALERT_CAMPAIGN, url: '/partner?tab=my-requests' },
            channels: ['PUSH', 'EMAIL', 'SMS'],
            critical: true,
          })
          rest++
        }
      }
      if (channels.includes('whatsapp')) {
        const res = await sendWaToUser(p.userId, WA.C53({ partnerId: p.id, name: p.user.name }), now)
        if (res?.ok) whatsapp++
        else if (res && 'skipped' in res && res.skipped) skipped[res.skipped] = (skipped[res.skipped] ?? 0) + 1
        else failed++
      }
    } catch (err) {
      failed++
      logger.warn('Request alert failed for a partner', { userId: p.userId, err: err instanceof Error ? err.message : err })
    }
  }
  return { eligible: recipients.length, rest, whatsapp, skipped, failed, done }
}
