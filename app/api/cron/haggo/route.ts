export const dynamic = 'force-dynamic'
export const maxDuration = 300

import { NextResponse } from 'next/server'
import { cronRoute } from '@/lib/system/cron'
import { tick } from '@/lib/haggo/runner'
import { checkTwilioHealth } from '@/lib/messaging/twilio-health'

/** Every 5 minutes, only a clock: Haggo's own schedule (Ajustes) decides whether a cycle or a report is due. */
export const GET = cronRoute('haggo', async () => {
  const twilio = await checkTwilioHealth().catch(() => ({ ok: null }))
  return NextResponse.json({ ok: true, twilio: twilio.ok, ...(await tick()) })
})
