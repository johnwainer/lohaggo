import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { ttlCached } from '@/lib/ttl-cache'

export async function GET() {
  try {
    const env = await ttlCached('payment-env', 60_000, async () => (await prisma.paymentConfig.findFirst({ select: { environment: true } }))?.environment ?? null)
    return NextResponse.json({ isTestMode: !env || env === 'TEST' })
  } catch (error) {
    return NextResponse.json({ isTestMode: true }, { status: 200 })
  }
}
