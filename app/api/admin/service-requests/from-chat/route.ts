import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { auditAdminAction, requireAdmin } from '@/lib/admin-utils'
import { createServiceRequest } from '@/lib/service-requests/ops'
import { chatOrigin, OpsError } from '@/lib/ops/origin'
import { storeChatPhotos } from '@/lib/chat/photos'

export const maxDuration = 60

/**
 * Superadmin: creates, for the client of a chat, the request the person asked for when the agent failed to create it.
 * It is the same path as the agent's crear_solicitud (partners are notified, the origin is the chat). `includePhotos`
 * takes the photos the person sent in the last 24 h.
 */
export async function POST(request: NextRequest) {
  const admin = await requireAdmin()
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!admin.isSuperAdmin) return NextResponse.json({ error: 'Solo el superadmin' }, { status: 403 })

  const body = await request.json().catch(() => ({}))
  const str = (k: string) => (typeof body[k] === 'string' ? body[k].trim() : '')
  const conversationId = str('conversationId')
  const serviceId = str('serviceId')
  const address = str('address')
  if (!conversationId || !serviceId || address.length < 5) return NextResponse.json({ error: 'Faltan conversationId, serviceId o address' }, { status: 400 })

  const conv = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, channel: true, userId: true, aiAgentId: true, aiAgentName: true } })
  if (!conv?.userId) return NextResponse.json({ error: 'La conversación no está vinculada a una cuenta de cliente' }, { status: 400 })
  const user = await prisma.user.findUnique({ where: { id: conv.userId }, select: { id: true, role: true, email: true } })
  if (!user || user.role !== 'CLIENT') return NextResponse.json({ error: 'La cuenta vinculada no es de un cliente' }, { status: 400 })

  let photoUrls: string[] = []
  if (body.includePhotos === true) {
    const msgs = await prisma.conversationMessage.findMany({
      where: { conversationId, direction: 'INBOUND', mediaUrl: { not: null }, sentAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      orderBy: { sentAt: 'asc' }, select: { mediaUrl: true, mediaType: true },
    })
    const urls = msgs.filter((m) => !m.mediaType || m.mediaType.startsWith('image/')).map((m) => m.mediaUrl as string).slice(0, 8)
    if (urls.length) photoUrls = (await storeChatPhotos(urls, 'lohaggo/service-requests')).urls
  }

  try {
    const sr = await createServiceRequest(
      { userId: user.id, role: 'CLIENT', email: user.email },
      { serviceId, address, city: str('city') || 'MEDELLIN', notes: str('notes') || undefined, isUrgent: body.isUrgent === true, preferredDate: null, preferredTime: null, photoUrls } as never,
      chatOrigin({ channel: conv.channel, conversationId: conv.id, agentId: conv.aiAgentId ?? 'admin', agentName: conv.aiAgentName }),
    )
    await auditAdminAction({
      actorId: admin.id, actorEmail: admin.email, action: 'SERVICE_REQUEST_CREATED_FROM_CHAT', entityType: 'ServiceRequest', entityId: sr.id,
      route: '/api/admin/service-requests/from-chat', details: JSON.stringify({ conversationId, serviceId, photos: photoUrls.length, partnersNotified: sr.partnersNotified }),
    }).catch(() => {})
    return NextResponse.json({ id: sr.id, partnersNotified: sr.partnersNotified, photos: photoUrls.length })
  } catch (err) {
    if (err instanceof OpsError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
