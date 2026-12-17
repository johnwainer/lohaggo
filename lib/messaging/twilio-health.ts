import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { getMessagingProviderRuntimeConfig } from '@/lib/messaging/provider-config'
import { notifyAdminsInApp } from '@/lib/inbox/escalation'

const logger = createLogger('twilio-health')
export const TWILIO_DOWN_INCIDENT = 'messaging:twilio-down'
const OPEN = ['OPEN', 'ACKNOWLEDGED'] as const

/**
 * Twilio carries every WhatsApp and SMS, in and out. A suspended or closed account (billing, policy) answers 401 to
 * everything and the chats simply stop arriving: nothing else notices. Every run asks Twilio about the account;
 * a problem opens one critical incident (WhatsApp to admins cannot work, so they also get it in the app and by push)
 * and it closes itself when the account answers «active» again.
 */
export async function checkTwilioHealth(): Promise<{ ok: boolean | null; detail?: string }> {
  const conf = (await getMessagingProviderRuntimeConfig()).twilio?.config
  if (!conf?.accountSid || !conf?.authToken) return { ok: null, detail: 'Twilio no está configurado' }
  let problem: string | null = null
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(conf.accountSid)}.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${conf.accountSid}:${conf.authToken}`).toString('base64')}` },
      signal: AbortSignal.timeout(10_000),
    })
    const data = (await res.json().catch(() => ({}))) as { status?: string; message?: string }
    if (res.status === 401 || res.status === 403) problem = data.message || 'Twilio rechazó las credenciales'
    else if (res.ok && data.status && data.status !== 'active') problem = `La cuenta de Twilio está «${data.status}»`
    else if (!res.ok && res.status < 500) problem = data.message || `Twilio respondió ${res.status}`
    else if (!res.ok) return { ok: null, detail: `Twilio respondió ${res.status}` }
  } catch (err) {
    logger.warn('Twilio unreachable', { err: err instanceof Error ? err.message : err })
    return { ok: null, detail: 'No se pudo consultar a Twilio' }
  }
  const open = await prisma.adminIncident.findFirst({ where: { type: TWILIO_DOWN_INCIDENT, status: { in: [...OPEN] } }, select: { id: true } })
  if (!problem) {
    if (open) await prisma.adminIncident.update({ where: { id: open.id }, data: { status: 'RESOLVED', resolvedBy: 'system', resolvedAt: new Date() } })
    return { ok: true }
  }
  if (open) {
    await prisma.adminIncident.update({ where: { id: open.id }, data: { occurrences: { increment: 1 }, lastSeenAt: new Date() } })
    return { ok: false, detail: problem }
  }
  const { openIncident } = await import('@/lib/ops/platform-ops')
  await openIncident({
    type: TWILIO_DOWN_INCIDENT, severity: 'CRITICAL', source: 'twilio-health', route: '/admin/messaging',
    title: 'Twilio no responde: no llegan ni salen mensajes de WhatsApp ni SMS',
    description: `${problem}. Revisa la cuenta de Twilio (saldo, suspensión o token) en console.twilio.com.`,
  })
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } })
  await notifyAdminsInApp(admins.map((a) => a.id), { title: 'Twilio no responde', message: `${problem}. No llegan mensajes de WhatsApp.`, url: '/admin/incidents', kind: 'twilio-down' })
  return { ok: false, detail: problem }
}
