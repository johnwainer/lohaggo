import { prisma } from '@/lib/prisma'
import { ttlCached } from '@/lib/ttl-cache'

export function workspaceTimezone(workspaceId: string) {
  return ttlCached(`ws-tz:${workspaceId}`, 10 * 60_000, () =>
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } }),
  )
}
